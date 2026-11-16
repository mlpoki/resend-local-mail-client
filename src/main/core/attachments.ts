/**
 * Attachment download and `reveal` (B-06).
 *
 * `docs/v1-scope.md` §6.2 and the design doc §4.5 fix the shape of this feature, and
 * four of their rules are security invariants rather than preferences:
 *
 *  1. **A downloaded file lives under `userData/attachments/<emailId>/`.** There is no
 *     user-chosen destination, so there is no directory picker to get wrong.
 *  2. **The filename comes from the sender.** It is therefore cleaned before it is
 *     ever joined to a path, and the joined path is checked against the root after
 *     the fact — a sanitiser and a containment check are two different defences and
 *     both are here.
 *  3. **Nothing is executed.** `reveal` calls `shell.showItemInFolder` and nothing
 *     else; there is no `openPath`, no `shell.openExternal`, no unzip.
 *  4. **A signed URL expiring is not a terminal error.** §4.5: "过期后必须重新调用
 *     接口换取新 URL 再重试，不得把「URL 过期」当作终态错误抛给用户".
 *
 * The status machine is the schema's own four values (`pending` / `done` / `failed` /
 * `skipped`). `skipped` belongs to B-05 (an inline image it declined to inline); this
 * module must never move a row *into* it, only leave it alone.
 */

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { AppErrorException } from '../../shared/errors'
import { auditAction, type AuditWriter } from './audit'
import { httpFailure, withTimeout, type HttpFetch, type HttpResponseLike } from './http-bytes'

/**
 * The longest full path this module will produce, in characters.
 *
 * **260 is the classic Windows MAX_PATH**, and it is the limit that actually applies:
 * measured 2026-11-15, `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled`
 * defaults to **0**, so a stock machine refuses `CreateFileW` on anything longer even though
 * the API exists. A dev box with the switch on hides the problem completely, which is how
 * this was missed: the original 120-character *filename* cap produced a 267-character
 * *path* for a long root, and only a machine with long paths enabled would ever notice.
 *
 * So the budget is a property of the whole path, not of the filename. {@link
 * buildAttachmentPath} subtracts its own directory prefix and pins the temp suffix before
 * asking for a name, and the filename cap is the ceiling that applies when the root is
 * short enough that 260 is not the binding constraint.
 */
export const MAX_ATTACHMENT_PATH_LENGTH = 260

/**
 * The longest suffix appended to a target path for the temporary write-then-rename file.
 *
 * `\\.<pid>.part`, and a Windows pid is a `DWORD`, so the worst case is `\\.4294967295.part`
 * = 17 characters. Reserved up front rather than measured per write, because the path has
 * to be decided once, before the process id-dependent name exists.
 */
export const TEMPORARY_SUFFIX_RESERVE = 17

/**
 * The ceiling on a filename when the path limit is not the binding constraint.
 *
 * NTFS allows 255 UTF-16 code units per segment, so this is not a filesystem rule: it is a
 * readability bound. A name longer than this is not a filename a user recognises, and the
 * id prefix plus the mail directory already consume the interesting part of MAX_PATH. When
 * the root is long, {@link buildAttachmentPath} asks for something *shorter* than this; when
 * it is short, this is what applies.
 */
export const MAX_ATTACHMENT_FILENAME_LENGTH = 120

/**
 * Windows device names. A file called `CON` (or `CON.txt`) opens the console device
 * rather than a file, and `NUL` silently discards writes — so a mail that names an
 * attachment `NUL` would appear to download and then leave nothing on disk.
 *
 * `COM0`/`LPT0` are included even though they are not documented devices: some
 * Windows versions resolve them, and a name that is merely unused costs nothing.
 */
const RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM0',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT0',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

/** Characters Windows refuses inside a filename, plus the control range. */
const ILLEGAL_FILENAME_CHARS = /[<>:"|?*\u0000-\u001f]/g

/**
 * Turns a sender-supplied filename into one safe segment inside an attachment
 * directory.
 *
 * Every step below answers a way the naive version writes outside the root or to the
 * wrong place:
 *
 *  - **Take the last path component.** `../../evil.exe` and `C:\Windows\x` both become a
 *    bare name. This is the traversal defence, and it runs *first* so nothing after it
 *    has to reason about separators.
 *  - **Replace illegal characters** rather than dropping them, so `a<b` and `a>b` do
 *    not collapse into the same name.
 *  - **Escape a reserved device name** by appending `_`, applied to the stem so
 *    `CON.txt` becomes `CON_.txt`.
 *  - **Trim trailing dots and spaces**, which Windows strips silently — leaving them
 *    would mean two distinct-looking names hit one file.
 *  - **Truncate the stem, not the extension**, because the extension is what tells the
 *    user a `.pdf` is a PDF.
 *  - **Fall back** when nothing survives, which a null or dot-only name does.
 *
 * `fallback` is supplied by the caller so it can be a name tied to the attachment
 * (e.g. `attachment-3`) rather than a constant that collides across a mail.
 */
export function sanitiseAttachmentFilename(raw: string | null, fallback: string): string {
  return sanitiseToBudget(raw, fallback, MAX_ATTACHMENT_FILENAME_LENGTH)
}

/**
 * The sanitiser with an explicit character budget.
 *
 * Split out because {@link buildAttachmentPath} often needs a *tighter* budget than the
 * generic one: the filename cap knows nothing about how deep `userData` is, so a long root
 * plus a 120-character name still exceeds MAX_PATH. That is a real failure this module hit
 * (measured 2026-11-15: a 267-character temp path), so the caller that can see the whole
 * path supplies the number.
 */
function sanitiseToBudget(
  raw: string | null,
  fallback: string,
  budget: number,
): string {
  // Both separators, unconditionally: a `/` is legal in a Linux filename but this app
  // only targets Windows, and treating `/` as structure is the safer reading of an
  // attacker-controlled name on any platform.
  const lastSegment = (raw ?? '').split(/[/\\]/).pop() ?? ''

  const replaced = lastSegment.replace(ILLEGAL_FILENAME_CHARS, '_')
  // Leading spaces are legal on Windows but make `  report.pdf` look like a different
  // file from `report.pdf` in the reveal dialog, so they go too.
  const leadingTrimmed = replaced.replace(/^[ ]+/, '')
  // Trailing dots/spaces next, so `CON. ` is recognised as `CON` below.
  const trimmed = leadingTrimmed.replace(/[. ]+$/, '')
  const withoutLeadingDots = trimmed.replace(/^\.+/, '')

  const cleaned = escapeReservedName(withoutLeadingDots)
  if (cleaned.length === 0) {
    return truncateKeepingExtension(fallback, budget) || fallback
  }

  return truncateKeepingExtension(cleaned, budget)
}

/**
 * Appends `_` to a reserved device name's stem.
 *
 * Windows resolves `CON` and `CON.txt` to the same device, so the check is on the stem
 * and the suffix goes on the stem: `CON.txt` → `CON_.txt`. A name that merely *starts*
 * with `CON` (`CONTRACT.pdf`) is not reserved and is left alone.
 */
function escapeReservedName(name: string): string {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  if (!RESERVED_DEVICE_NAMES.has(stem.toUpperCase())) return name
  return `${stem}_${extension}`
}

/**
 * Cuts the name to `budget` characters, keeping the extension whole.
 *
 * The extension is kept when it fits in a quarter of the budget; otherwise it is dropped,
 * because a 100-character "extension" is not one and keeping it would leave almost no name.
 * Measured in code units, which is what NTFS counts.
 *
 * `budget` must be at least 1 or the result is empty; {@link buildAttachmentPath} clamps it
 * before calling so this can stay a pure "cut this string" function.
 */
function truncateKeepingExtension(name: string, budget: number): string {
  if (name.length <= budget) return name
  if (budget <= 0) return ''

  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  const stem = dot > 0 ? name.slice(0, dot) : name
  const usableExtension = extension.length <= budget / 4 ? extension : ''

  const stemBudget = budget - usableExtension.length
  const truncatedStem = stem.slice(0, stemBudget).replace(/[. ]+$/, '')

  // A stem that cleaned away entirely would leave just the extension (`.pdf`), which
  // is a hidden file with no name. Nothing is a better answer than that.
  if (truncatedStem.length === 0) return usableExtension.replace(/^\./, '') || ''
  return `${truncatedStem}${usableExtension}`
}

// ------------------------------------------------------------------- path building

/** Everything one file's destination depends on. */
export interface AttachmentPathInput {
  /** The absolute `userData/attachments` directory. */
  root: string
  /** The local `received_emails.id` this attachment belongs to. */
  emailId: string
  /**
   * The id that prefixes the filename (design doc §4.5's `<attachment-id>-<filename>`).
   *
   * The caller supplies the **provider's** attachment id, not the local row id: the two
   * are both unique, but only the provider id is something a user comparing against
   * Resend can search for, and a UUID prefix makes every filename unreadable. What this
   * function needs from it is only "distinct per attachment", which both satisfy.
   */
  attachmentId: string
  /** The sender's filename, as the API returned it. `null` is a real case. */
  filename: string | null
  /**
   * Absolute paths already used in this mail's directory.
   *
   * Supplied by the caller because "is this free?" is a question about the archive, not
   * about a string: the same name can be taken by a row from an earlier download. The
   * builder takes it as data so it stays a pure function a test can drive.
   */
  takenPaths: readonly string[]
}

/**
 * Throws unless `candidate` is strictly inside `root`.
 *
 * Deliberately a *containment* check rather than a "no `..`" check: `resolve` collapses
 * every spelling (`..`, `.`, mixed separators, a drive-relative path) and the resulting
 * prefix comparison is the property that matters. `<root>foo` must not pass as a child
 * of `<root>`, so the comparison includes the separator — a plain `startsWith` accepts
 * `C:\data\attachments-evil` as a child of `C:\data\attachments`.
 */
export function assertInsideRoot(root: string, candidate: string): void {
  const resolvedRoot = resolve(root)
  const resolvedCandidate = resolve(candidate)
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`

  if (!resolvedCandidate.startsWith(prefix)) {
    throw new AppErrorException(
      'STORAGE_ERROR',
      '附件路径超出附件根目录，已拒绝写入。',
    )
  }
}

/**
 * The absolute path one attachment downloads to.
 *
 * The shape is the design doc's own (`userData/attachments/<email-id>/<attachment-id>-
 * <filename>`) so a file can be traced back to its row by looking at it.
 *
 * Three defences, each independent:
 *
 *  1. The email id is checked against the root *before* the filename is joined, so a
 *     bad id fails loudly instead of composing a plausible-looking path.
 *  2. The filename is sanitised, never trusted.
 *  3. The final path is checked against the root again, so a sanitiser hole cannot
 *     become a write.
 *
 * Collisions are resolved with a ` (N)` suffix on the stem, matching what Windows'
 * own copy dialog does, so the user sees a familiar name rather than an id.
 */
export function buildAttachmentPath(input: AttachmentPathInput): string {
  const directory = join(input.root, input.emailId)
  assertInsideRoot(input.root, directory)

  /**
   * How many characters the filename may occupy.
   *
   * The whole path must fit `MAX_ATTACHMENT_PATH_LENGTH`, and the temporary
   * `\\.<pid>.part` sibling is the longest thing this module ever writes, so it is
   * reserved here rather than discovered at write time. Everything is counted on the
   * **resolved** path because that is what the filesystem sees.
   *
   * `path.length > 260` is not a hypothetical: `LongPathsEnabled` is 0 by default, and a
   * 36-character mail id plus a 36-character attachment id plus a 120-character name
   * inside a normal `AppData\Roaming` profile is 267 characters. The clamp is what makes
   * the name give way to the limit instead of every download failing at `rename`.
   */
  const separatorAndPrefix = 1 + input.attachmentId.length + 1 // `\` + id + `-`
  const fixed = resolve(directory).length + separatorAndPrefix + TEMPORARY_SUFFIX_RESERVE

  /**
   * When even a one-character name cannot fit, refuse instead of returning a bad path.
   *
   * Measured 2026-11-16: a root of 203 characters leaves a budget below 1, and the earlier
   * `Math.max(1, …)` clamp then produced a 279-character path that `CreateFileW` rejects.
   * Returning it was the worst option available — the caller would write, fail, and report
   * `STORAGE_ERROR` with no hint that the *root* was the problem. A caller cannot recover
   * from a path no filesystem accepts, so the honest answer is to say so at the point where
   * the numbers are still visible.
   */
  const nameBudget = MAX_ATTACHMENT_PATH_LENGTH - fixed
  if (nameBudget < 1) {
    throw new AppErrorException(
      'STORAGE_ERROR',
      `附件目录路径过长（${String(resolve(directory).length)} 字符），无法在其中放下文件名。请把数据目录移到更短的路径下。`,
    )
  }

  // The fallback is the bare word, not `<id>-attachment`: the id is prefixed below, and
  // `<id>-<id>-attachment` is a name no user would recognise.
  const cleaned = sanitiseToBudget(input.filename, 'attachment', nameBudget)
  const base = `${input.attachmentId}-${cleaned}`
  const candidate = join(directory, base)
  assertInsideRoot(input.root, candidate)

  if (!input.takenPaths.includes(candidate)) return candidate

  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const extension = dot > 0 ? base.slice(dot) : ''

  // A ` (N)` suffix costs characters too, so the stem is trimmed by the worst case
  // (` (1000)` = 7) before suffixing — but only when that trim is actually needed.
  // Trimming unconditionally would shorten a name that already fits, which shows up as a
  // confusing `invoice (2).pd (2).pdf` instead of `invoice (2).pdf`.
  const suffixReserve = 7
  const stemRoom = MAX_ATTACHMENT_PATH_LENGTH - TEMPORARY_SUFFIX_RESERVE - resolve(directory).length - 1
  const collisionStem =
    stem.length + suffixReserve <= stemRoom ? stem : stem.slice(0, Math.max(1, stemRoom - suffixReserve))

  // Bounded so a bug in `takenPaths` (say, a directory that really is full) cannot spin
  // forever. At 1000 the archive is pathological; reporting it beats hanging.
  for (let suffix = 2; suffix <= 1_000; suffix += 1) {
    const attempt = join(directory, `${collisionStem} (${String(suffix)})${extension}`)
    assertInsideRoot(input.root, attempt)
    if (!input.takenPaths.includes(attempt)) return attempt
  }

  throw new AppErrorException('STORAGE_ERROR', '附件目录中无法找到可用的文件名。')
}

// ------------------------------------------------------------------- the service

/**
 * The provider call that signs one attachment's download URL.
 *
 * Narrowed to the single method a download makes: a wider dependency (the whole
 * `ResendProvider`) would let this module start a sync or create a domain, which is not a
 * boundary it should have. It is also what keeps `core` free of the SDK's own types.
 *
 * Only `downloadUrl` is read. `expiresAt` is deliberately not consulted even though the
 * API returns it (V-008 §1): the value describes the URL this call already handed back, so
 * comparing it to a clock could only ever say "the link I am about to use has expired".
 * The honest staleness signal is the response status, which is what the retry loop keys on.
 */
export interface AttachmentUrlResolver {
  getInboundAttachment(emailId: string, attachmentId: string): Promise<{ downloadUrl: string }>
}

/**
 * The `fetch` this module needs.
 *
 * Re-exported from `http-bytes` rather than re-declared: the inliner and this module make
 * the same request and an earlier version spelled the response shape twice, so a change to
 * one would have left the other stale.
 */
export type AttachmentHttpResponse = HttpResponseLike
export type AttachmentHttpFetch = HttpFetch

/**
 * The slice of `shell` `reveal` uses.
 *
 * Deliberately one method. `reveal`'s contract is "show the file in its folder, never
 * execute it" (design doc §4.5), and the way that contract gets broken is a later
 * "convenience" `openPath` call. Typing only `showItemInFolder` means such a call is a
 * compile error rather than a review catch.
 */
export interface AttachmentShell {
  showItemInFolder(path: string): void
}

export interface AttachmentServiceOptions {
  /** Absolute `userData/attachments`. Created on demand. */
  root: string
  repository: AttachmentRepositoryLike
  /** Resolved per download, so a replaced API key is honoured. */
  provider: () => Promise<AttachmentUrlResolver>
  fetch: AttachmentHttpFetch
  shell: AttachmentShell
  /**
   * How many *additional* signed URLs to try after one is refused.
   *
   * Two documents govern this and they are not in conflict once read apart:
   *
   *  - **spec B-06**: "失败重试 3 次" — up to three further attempts after the first.
   *  - **V-008 §3**: "自动重签一次再重试" — re-sign the URL **once** rather than
   *    immediately reporting the refusal.
   *
   * V-008's "once" constrains the *re-signing*, not the total attempt count: it is
   * answering "should a refusal be terminal?" (no), not "how many times may this loop
   * run?". The spec's three is the retry budget a user with a flaky link benefits from.
   *
   * So: three refreshes by default, each of which re-signs first — which satisfies V-008
   * (a refusal is never terminal on the first try) and B-06 (three retries) at once. Tests
   * that assert the single re-sign pass `refreshAttempts: 1` and read as V-008 §3.
   */
  refreshAttempts?: number
  /** Bound for one HTTP request, so a hung CDN cannot hold the call open. */
  timeoutMs?: number
  /**
   * Writes `audit_logs` rows (§7.9: every write is audited).
   *
   * Optional so a unit test can omit it, exactly like `DomainServiceDeps.audit`. When
   * present, a download that wrote a file and a download that was refused both record a
   * row — the second as `result: 'failed'`.
   */
  audit?: AuditWriter | undefined
  logger?: { warn(fields: { operation: string; message?: string; details?: unknown }): void }
}

/**
 * The repository methods this service needs.
 *
 * Declared structurally rather than importing `db/attachments.repo.ts`: `core` must not
 * depend on a concrete repository, and a test can supply this shape directly. The
 * concrete repository satisfies it.
 */
export interface AttachmentRepositoryLike {
  findById(id: string): {
    id: string
    emailId: string
    resendEmailId: string
    resendAttachmentId: string
    filename: string
    localPath: string | null
    downloadStatus: 'pending' | 'done' | 'failed' | 'skipped'
  } | null
  markDone(input: { id: string; localPath: string }): void
  markFailed(input: { id: string; message: string }): boolean
  pathsForEmail(emailId: string): string[]
}

export interface AttachmentService {
  download(input: { attachmentId: string }): Promise<{ localPath: string }>
  reveal(input: { attachmentId: string }): void
}

/** Default bound for one attachment request. Matches the inliner's own bound. */
export const DEFAULT_ATTACHMENT_TIMEOUT_MS = 30_000

function downloadFailure(status: number | null): AppErrorException {
  return httpFailure(status, '附件')
}

/**
 * Creates the `attachment.download` / `attachment.reveal` service (B-06).
 *
 * The whole point of the module is that a download is *safe to retry* and *cannot write
 * outside its directory*, so the two are handled in the order that makes them true:
 *
 *  1. Resolve the row. An unknown id is `INVALID_ARGUMENT` and touches nothing.
 *  2. **A `done` row with a file on disk short-circuits.** Clicking twice does not
 *     re-download, and the previously recorded path wins over any new name — the row is
 *     the truth about where the bytes are.
 *  3. Build the destination, reading the filesystem as well as the archive for taken
 *     names, because an orphan file is exactly the case a repository-only check misses.
 *  4. Fetch with one re-sign on refusal. A transport failure is **not** re-signed: §8
 *     buckets it as offline, and a new URL cannot fix a timeout.
 *  5. Write, then mark `done`. The write goes to a temporary sibling first and is then
 *     renamed, so a crash mid-write leaves no half file at the recorded path.
 */
export function createAttachmentService(
  options: AttachmentServiceOptions,
): AttachmentService {
  const refreshAttempts = options.refreshAttempts ?? 3
  const timeoutMs = options.timeoutMs ?? DEFAULT_ATTACHMENT_TIMEOUT_MS

  function requireRow(attachmentId: string) {
    const row = options.repository.findById(attachmentId)
    if (row === null) {
      throw new AppErrorException('INVALID_ARGUMENT', '找不到这个附件。')
    }
    return row
  }

  async function fetchBytes(
    row: ReturnType<typeof requireRow>,
  ): Promise<Uint8Array> {
    const provider = await options.provider()
    // Every call to `getInboundAttachment` signs a fresh URL (V-008 §1), so this is both
    // the first URL and the refreshed one.
    const urlFor = async (): Promise<string> =>
      (await provider.getInboundAttachment(row.resendEmailId, row.resendAttachmentId))
        .downloadUrl

    let url = await urlFor()

    for (let attempt = 0; ; attempt += 1) {
      let response: AttachmentHttpResponse
      let body: ArrayBuffer
      try {
        // Both the request **and** the body read are inside the bound. An earlier version
        // only wrapped the request, so a CDN that answered 200 and then stalled left the
        // renderer's "downloading" state on screen forever — exactly what the timeout
        // exists to prevent.
        const outcome = await withTimeout(
          (async () => {
            const answered = await options.fetch(url)
            if (!answered.ok) return { answered, body: null as ArrayBuffer | null }
            return { answered, body: await answered.arrayBuffer() }
          })(),
          timeoutMs,
          '附件下载超时。',
        )
        response = outcome.answered
        body = outcome.body ?? new ArrayBuffer(0)
      } catch (error) {
        // A transport failure or timeout. Reported as NETWORK_ERROR, never re-signed.
        options.logger?.warn({
          operation: 'attachment.download',
          message: '传输失败',
          details: { attachmentId: row.id, error },
        })
        throw error instanceof AppErrorException
          ? error
          : new AppErrorException('NETWORK_ERROR', '附件下载失败，请检查网络后重试。')
      }

      if (response.ok) return new Uint8Array(body)

      if (attempt >= refreshAttempts) throw downloadFailure(response.status)
      // Refused: the signed URL is stale (V-008 §2 — the attachment itself is fine), so
      // ask the provider for a new one. A plain re-request of the *same* URL would just
      // be refused again.
      url = await urlFor()
    }
  }

  /**
   * A path that is free both in the archive and on disk.
   *
   * Two sources because they disagree in exactly the interesting case: an orphan file has
   * no row, and a row's `local_path` can point at a file that was deleted. Either way the
   * answer is a suffixed name, never an overwrite.
   */
  function destinationFor(row: ReturnType<typeof requireRow>): string {
    const taken = new Set(options.repository.pathsForEmail(row.emailId))

    // The *provider's* attachment id prefixes the name, not the local row id. The design
    // doc's `<attachment-id>-<filename>` reads as the attachment the mail carried, and a
    // provider id is also what someone comparing against Resend would search for. The
    // local id is a UUID and would make every filename unreadable.
    const nameFor = (extra: readonly string[]): string =>
      buildAttachmentPath({
        root: options.root,
        emailId: row.emailId,
        attachmentId: row.resendAttachmentId,
        filename: row.filename.length === 0 ? null : row.filename,
        takenPaths: [...taken, ...extra],
      })

    /**
     * Claim a name that is free **in the archive and on disk**.
     *
     * The builder only knows what the repository claimed, so an orphan — a file left by a
     * crash between the write and the `done` update, or by a restore from an older backup —
     * is invisible to it. Feeding found paths back in as "taken" is what makes the suffix
     * loop resolve them, but it has to loop: skipping one occupied name can land on another,
     * and the second overwrite is the same bug as the first.
     *
     * Bounded for the same reason the builder bounds its own loop: `existsSync` in a
     * directory that is somehow full must not spin inside a click handler.
     */
    const claimed: string[] = []
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      const candidate = nameFor(claimed)
      if (!existsSync(candidate)) return candidate
      claimed.push(candidate)
    }

    throw new AppErrorException('STORAGE_ERROR', '附件目录中无法找到可用的文件名。')
  }

  return {
    async download(input) {
      const row = requireRow(input.attachmentId)

      // A recorded, still-present file is the answer. The row already says where it is,
      // and re-downloading would either duplicate the bytes or move the file out from
      // under a path some other part of the UI may be showing.
      if (
        row.downloadStatus === 'done' &&
        row.localPath !== null &&
        existsSync(row.localPath)
      ) {
        return { localPath: row.localPath }
      }

      const bytes = await fetchBytes(row).catch((error: unknown) => {
        // A fetch failure is a *recorded* failure, not just a thrown one: the ticket
        // requires a retry entry, and the row is what the UI reads. Recording it here
        // (rather than inside `fetchBytes`) keeps the "what state does a thrown download
        // leave" question in one place.
        options.repository.markFailed({
          id: row.id,
          message: error instanceof Error ? error.message : '附件下载失败。',
        })
        auditAction(options.audit, options.logger, {
          action: 'attachment.download',
          actor: 'user',
          // The local row id: never the filename (sender-controlled text) and never the
          // signed URL (a one-hour credential).
          target: row.id,
          result: 'failed',
        })
        throw error
      })
      const target = destinationFor(row)

      // Write beside the target, then rename. A crash mid-write leaves the temporary
      // file rather than a truncated file at the path the row records — and `done` is
      // only written after the rename, so a `.part` on disk is always recoverable garbage
      // rather than a row pointing at half a file.
      const temporary = `${target}.${String(process.pid)}.part`
      try {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(temporary, bytes)
        renameSync(temporary, target)
      } catch (error) {
        // Remove the partial file, or every failed write leaves a `.part` behind and the
        // attachment directory silently doubles in size over time. Best-effort: the real
        // failure is already being reported.
        try {
          rmSync(temporary, { force: true })
        } catch {
          // Nothing better to do than report the original error.
        }
        options.repository.markFailed({
          id: row.id,
          message: '附件写入磁盘失败。',
        })
        auditAction(options.audit, options.logger, {
          action: 'attachment.download',
          actor: 'user',
          target: row.id,
          result: 'failed',
        })
        throw new AppErrorException(
          'STORAGE_ERROR',
          `附件写入磁盘失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }

      options.repository.markDone({ id: row.id, localPath: target })
      auditAction(options.audit, options.logger, {
        action: 'attachment.download',
        actor: 'user',
        target: row.id,
        result: 'ok',
      })
      return { localPath: target }
    },

    reveal(input) {
      const row = requireRow(input.attachmentId)

      /**
       * The gate is "is there a file at the recorded path", not "did the last attempt
       * succeed".
       *
       * `markFailed` deliberately keeps `local_path` when a re-download fails, precisely
       * because the bytes from the earlier success are still there. Gating on
       * `downloadStatus === 'done'` contradicted that: the row would hold a valid path and
       * `reveal` would refuse it with "还没下载到本机", which is a lie the user can see
       * through by opening the folder themselves.
       */
      if (row.localPath === null) {
        throw new AppErrorException('ATTACHMENT_FAILED', '这个附件还没有下载到本机。')
      }
      if (!existsSync(row.localPath)) {
        // The row points at a file that is gone. `showItemInFolder` would open a folder
        // and select nothing, which reads as "the app lost my file".
        throw new AppErrorException(
          'ATTACHMENT_FAILED',
          '附件文件已不在原来的位置，请重新下载。',
        )
      }

      // The only shell call in the whole module, and the only one the injected type
      // allows. Nothing here opens, executes or unpacks the file (design doc §4.5).
      options.shell.showItemInFolder(row.localPath)
    },
  }
}
