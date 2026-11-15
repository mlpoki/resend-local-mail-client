import { AppErrorException } from '../../../shared/errors'
import { bareMessageId } from '../threading'
import type { InboundAttachmentRef } from '../../resend/provider'

/**
 * `cid:` images become `data:` URIs before the HTML is archived (B-05,
 * `docs/v1-scope.md` §6.2).
 *
 * The renderer runs in a sandboxed iframe whose CSP is
 * `img-src data:` (ADR-0002), so a `cid:` reference could never display: the
 * inlining has to happen here, on the way in, and the archived HTML has to be
 * self-contained. That is the whole reason this module exists rather than the
 * renderer resolving ids at display time.
 *
 * Four rules from §6.2, and the negative ones are the security-relevant half:
 *
 *  1. A `cid:` image is fetched and replaced by a `data:` URI.
 *  2. A single image over **5 MB** is skipped and **marked** — never truncated, so
 *     a partial image cannot be mistaken for the real one.
 *  3. A failed download must not cost the mail its body: the original `cid:`
 *     reference stays, the skip is recorded, and the caller still archives the mail
 *     as `complete`.
 *  4. A remote `http(s)` image is **never** rewritten. It is the renderer's job to
 *     substitute a placeholder (B-10), and rewriting it here would also mean the
 *     archive could no longer show what the sender actually sent.
 *
 * Consequences of rule 4 that are easy to break by "helpfully" inlining more:
 * protocol-relative (`//host/x.png`), `data:`, `blob:` and relative `src` values are
 * all left alone. Only `cid:` is in scope.
 */

/**
 * The per-image ceiling from §6.2.
 *
 * A byte count, not a "reasonable" number: the spec says 5 MB and this is the one
 * place it appears, so a future change is a one-line edit rather than a search.
 */
export const INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024

/**
 * Why one `cid:` reference was not inlined.
 *
 * `failed` means the bytes could not be obtained; `too-large` means they were refused
 * on size. The archive stores this token so the renderer can explain the gap instead of
 * showing a silently broken image, and the two are genuinely different things to say.
 */
export type InlineSkipReason = 'too-large' | 'failed'

/**
 * One `cid:` image that was left as a reference, with enough context to explain it.
 *
 * This is the **single** description of a skip: `mail.repo` stores it and
 * `runner`/`inlineCidImages` produce it, so there is no second near-identical type to
 * drift from this one. `contentId` is kept because it is what the log line names — the
 * attachment id alone does not say which image the sender meant.
 */
export interface InlineSkip {
  /** The `cid:` value as the body wrote it. */
  contentId: string
  /** The provider's attachment id, which is the row's `resend_attachment_id`. */
  attachmentId: string
  reason: InlineSkipReason
}

export interface InlineSuccess {
  contentId: string
  attachmentId: string
}

export interface InlineCidResult {
  /** The HTML with every resolvable `cid:` replaced. `null` in, `null` out. */
  html: string | null
  /**
   * The images that were inlined.
   *
   * Not read by production code — the evidence that an image was inlined is the
   * `data:` URI in `html`. It exists so a test can assert *which* attachments were
   * fetched and replaced without regex-matching base64 out of the body.
   */
  inlined: InlineSuccess[]
  /**
   * Images that were left as `cid:` references, with the reason.
   *
   * The caller turns these into archive rows, which is what makes "skipped" a fact
   * the UI can show instead of a silently broken image.
   */
  skipped: InlineSkip[]
}

/**
 * What a fetch needs to know besides the attachment itself.
 *
 * `resendEmailId` is here because the provider's attachment endpoint is addressed by
 * `(emailId, attachmentId)`; the embedded ref does not carry its own mail's id, so
 * without it a fetcher could not resolve a signed URL at all.
 */
export interface InlineImageFetchContext {
  resendEmailId: string
}

/**
 * Fetches the bytes of one attachment.
 *
 * Separate from "make an HTTP request" so the module has no `fetch` of its own: the
 * caller supplies the credentialed download (which first has to turn the ref into a
 * signed URL), and the tests can supply bytes without a server. Implemented in
 * production by {@link createInlineImageInliner}.
 */
export interface InlineImageFetch {
  fetch(attachment: InboundAttachmentRef, context: InlineImageFetchContext): Promise<Uint8Array>
}

/** The parts of the detail this step needs. Narrow so a caller cannot pass more. */
export interface InlineCidInput {
  html: string | null
  /** The detail's embedded attachment refs — metadata only, no download URL. */
  attachments: readonly InboundAttachmentRef[]
  /** Passed through to the fetcher so it can resolve a signed URL. */
  resendEmailId: string
}

/**
 * The `cid:` value of a `src` attribute, or `null` when the attribute names
 * anything else.
 *
 * Percent escapes are decoded because a quoted-printable body can arrive with `@`
 * written as `%40` while the content id itself is bare; without this the two would
 * not match and the image would silently stay a `cid:`. An undecodable escape leaves
 * the raw text, which then simply fails to match an attachment — the safe outcome.
 */
function cidValue(src: string): string | null {
  const match = /^\s*cid:\s*(.*?)\s*$/i.exec(src)
  if (match === null) return null
  const raw = match[1] ?? ''
  if (raw.length === 0) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * The content id without the angle brackets a header carries.
 *
 * `In-Reply-To`-style values arrive framed as `<id>`; the body writes `cid:id`.
 * Normalising both sides here is what lets either spelling match.
 *
 * Delegates to `core/threading`'s {@link bareMessageId}, which is the same
 * "strip the conventional `<...>` wrapper" rule. One implementation means a `cid:` and a
 * `Message-ID` can never disagree about what counts as the id — and unlike that
 * function this one cannot return `null`, because an empty content id simply matches
 * nothing rather than needing a distinct absence signal.
 */
function bareContentId(raw: string): string {
  return bareMessageId(raw) ?? ''
}

/**
 * Every `src="cid:..."` in the body, in document order.
 *
 * Deliberately a regex over the `src` attribute rather than a DOM parse: the HTML is
 * attacker-controlled and being stored raw, and a parser would round-trip it through
 * its own serialiser — changing the markup the user is archiving for reasons that have
 * nothing to do with images. The pattern is anchored on the attribute and accepts
 * either quote style, which is the whole grammar this step needs.
 *
 * A `src` with no value, or a `src=` followed by an unquoted value, is not matched;
 * both are malformed enough that leaving them alone is the safe reading.
 */
const CID_SRC = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi

/** Every distinct `cid:` value the body references, in first-appearance order. */
function referencedCids(html: string): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const match of html.matchAll(CID_SRC)) {
    const src = match[1] ?? match[2] ?? ''
    const cid = cidValue(src)
    if (cid === null || seen.has(cid)) continue
    seen.add(cid)
    ordered.push(cid)
  }
  return ordered
}

/** Base64 of raw bytes, without a DOM or a `Buffer` global dependency. */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  // Chunked so a large image cannot blow the argument limit of `fromCharCode`.
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/** A `data:` URI for an inline image, using the attachment's own content type. */
function dataUri(contentType: string, bytes: Uint8Array): string {
  // The type comes from the API and ends up inside an attribute, so it is reduced to
  // a media-type token instead of being trusted verbatim: a value with a quote in it
  // would break out of the attribute the replacement is written into.
  const mediaType = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream'
  return `data:${mediaType};base64,${toBase64(bytes)}`
}

/**
 * Replaces one `cid:` reference with a `data:` URI, everywhere it appears.
 *
 * The replacement is always written with double quotes, whatever the sender used, and
 * that is deliberate: the value being inserted is base64 plus a media type, so it can
 * never contain a quote, and normalising the quoting is one less way for the archived
 * markup to differ from itself across two syncs of the same mail. The *original*
 * quoting only matters for finding the attribute, which {@link CID_SRC} handles by
 * accepting either style.
 *
 * Only an attribute whose `cid:` value matches is touched: `replace` walks the whole
 * document, so a body with several images keeps each one's own reference intact.
 */
function replaceCid(html: string, cid: string, uri: string): string {
  const wanted = bareContentId(cid)
  return html.replace(CID_SRC, (match, doubleQuoted?: string, singleQuoted?: string) => {
    const src = doubleQuoted ?? singleQuoted ?? ''
    const current = cidValue(src)
    if (current === null || bareContentId(current) !== wanted) return match
    return `src="${uri}"`
  })
}

/**
 * Inlines every resolvable `cid:` image (B-05).
 *
 * Failure policy, stated once because it is the caller's guarantee: **this function
 * does not throw for a per-image problem.** An oversize image and a failed download
 * both come back as a recorded skip with the original reference intact, because the
 * mail's body is more valuable than any one image and a throw here would fail the
 * whole mail on every subsequent sync pass.
 */
export async function inlineCidImages(
  input: InlineCidInput,
  fetcher: InlineImageFetch,
): Promise<InlineCidResult> {
  if (input.html === null) return { html: null, inlined: [], skipped: [] }

  const byContentId = new Map<string, InboundAttachmentRef>()
  for (const attachment of input.attachments) {
    if (attachment.contentId === null) continue
    const key = bareContentId(attachment.contentId)
    if (!byContentId.has(key)) byContentId.set(key, attachment)
  }

  let html = input.html
  const inlined: InlineSuccess[] = []
  const skipped: InlineSkip[] = []

  for (const cid of referencedCids(input.html)) {
    const attachment = byContentId.get(bareContentId(cid))
    // A body can name a part that was never delivered. Nothing to inline.
    if (attachment === undefined) continue

    // The declared size is a hint; skipping on it avoids a pointless 5 MB download.
    if (attachment.size > INLINE_IMAGE_MAX_BYTES) {
      skipped.push({ contentId: cid, attachmentId: attachment.id, reason: 'too-large' })
      continue
    }

    let bytes: Uint8Array
    try {
      bytes = await fetcher.fetch(attachment, { resendEmailId: input.resendEmailId })
    } catch {
      // Rule 3: the mail keeps its body. Any error is a per-image skip, including a
      // transport throwing a plain `Error` — the caller is mid-archive and must not
      // be handed an exception that fails the row.
      skipped.push({ contentId: cid, attachmentId: attachment.id, reason: 'failed' })
      continue
    }

    // Re-checked after the fact: the metadata can under-report, and inlining a
    // 20 MB body would put it in the archive regardless of what the API claimed.
    if (bytes.byteLength > INLINE_IMAGE_MAX_BYTES) {
      skipped.push({ contentId: cid, attachmentId: attachment.id, reason: 'too-large' })
      continue
    }

    html = replaceCid(html, cid, dataUri(attachment.contentType, bytes))
    inlined.push({ contentId: cid, attachmentId: attachment.id })
  }

  return { html, inlined, skipped }
}

// ------------------------------------------------------------ the HTTP downloader

/** The `fetch` this module needs, declared structurally so no DOM lib is required. */
export interface InlineImageHttpResponse {
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
}

export type InlineImageHttpFetch = (url: string) => Promise<InlineImageHttpResponse>

/**
 * Resolves the signed URL for one embedded attachment.
 *
 * The detail's refs carry no `download_url` at all (V-001 §4 measured the two shapes
 * separately), so the URL has to come from the attachment endpoint — that is
 * `InboundProvider.getInboundAttachment`, wrapped by the caller so this module stays
 * provider-free.
 */
export type InlineImageUrlResolver = (
  resendEmailId: string,
  attachmentId: string,
) => Promise<{ downloadUrl: string }>

export interface InlineImageInlinerOptions {
  /** Injected so `main` never reaches for a global that a test cannot replace. */
  fetch: InlineImageHttpFetch
  /** Turns an attachment ref into a signed URL. Required: a ref alone has none. */
  resolveUrl: InlineImageUrlResolver
  /**
   * How many times to re-resolve a refused URL before giving up.
   *
   * V-008 measured that signed URLs expire (the hard floor was not established), so a
   * 403/410 is an expected condition rather than a dead image. One refresh covers the
   * realistic case — a sync that read the detail a while ago — and more would just be
   * a slow way to fail.
   */
  refreshAttempts?: number
  /**
   * Bounds one HTTP request so a hung CDN cannot stall a whole sync round.
   *
   * The runner has no per-mail timeout of its own, so this is where "one slow image
   * does not block the archive" is enforced.
   */
  timeoutMs?: number
}

/** One failed attempt, as the error the caller's log will carry. */
function downloadFailure(status: number | null): AppErrorException {
  if (status === null) {
    return new AppErrorException('NETWORK_ERROR', '图片下载失败，请检查网络后重试。')
  }
  return new AppErrorException('ATTACHMENT_FAILED', `图片下载失败（HTTP ${String(status)}）。`)
}

/**
 * The production {@link InlineImageFetch}.
 *
 * It exists as an adapter in both directions: down to `fetch` plus the provider, and
 * up to the `InlineImageFetch` that `inlineCidImages` consumes. Two facts justify the
 * shape:
 *
 *  - A refusal is retried **once with a freshly resolved URL**, because V-008 showed
 *    the signed URL expires and the attachment is still on the provider's side.
 *  - A transport failure is **not** retried: §8 buckets it as offline/timeout, which
 *    a new URL cannot fix.
 */
export function createInlineImageInliner(
  options: InlineImageInlinerOptions,
): InlineImageFetch {
  const refreshAttempts = options.refreshAttempts ?? 1
  const timeoutMs = options.timeoutMs ?? DEFAULT_INLINE_IMAGE_TIMEOUT_MS

  /** One request, bounded, mapped to "bytes or the status that refused them". */
  async function attempt(
    url: string,
  ): Promise<{ bytes: Uint8Array } | { status: number }> {
    let response: InlineImageHttpResponse
    try {
      response = await withTimeout(options.fetch(url), timeoutMs)
    } catch {
      // A transport-level rejection or a timeout: §8's offline bucket. Retrying the
      // URL cannot help, so the caller sees NETWORK_ERROR and the image is skipped.
      throw downloadFailure(null)
    }
    if (!response.ok) return { status: response.status }
    return { bytes: new Uint8Array(await response.arrayBuffer()) }
  }

  return {
    async fetch(attachment, context) {
      // The first URL always comes from the provider: the ref has none.
      let url = (await options.resolveUrl(context.resendEmailId, attachment.id)).downloadUrl

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = await attempt(url)
        if ('bytes' in result) return result.bytes

        if (attemptIndex >= refreshAttempts) throw downloadFailure(result.status)
        url = (await options.resolveUrl(context.resendEmailId, attachment.id)).downloadUrl
      }
    },
  }
}

/** Default bound for one image request. Matches the domain client's own bound. */
export const DEFAULT_INLINE_IMAGE_TIMEOUT_MS = 15_000

/**
 * Awaits `promise`, rejecting as `NETWORK_ERROR` once `timeoutMs` elapses.
 *
 * `fetch` has no cross-runtime timeout option here, and a hung CDN would otherwise
 * hold a sync round open indefinitely — the scheduler refuses to start a second round
 * while one is in flight, so one stuck image means no mail arrives at all.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new AppErrorException('NETWORK_ERROR', '图片下载超时。'))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
