import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { AppErrorException } from '../../src/shared/errors'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createAuditWriter } from '../../src/main/core/audit'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createAttachmentRepository } from '../../src/main/db/attachments.repo'
import {
  MAX_ATTACHMENT_FILENAME_LENGTH,
  assertInsideRoot,
  buildAttachmentPath,
  createAttachmentService,
  sanitiseAttachmentFilename,
  type AttachmentHttpFetch,
} from '../../src/main/core/attachments'
import type { InboundDetail, InboundProvider } from '../../src/main/resend/provider'

/**
 * B-06: attachment filenames are attacker-controlled text that becomes a path.
 *
 * The ticket names four samples that must be "清理或拒绝，不落盘到根目录外":
 *
 *  - `../../evil.exe` — a traversal attempt;
 *  - `CON` — a Windows reserved device name;
 *  - 超长名 — a name longer than a filesystem segment allows;
 *  - 同名冲突 — two attachments whose names collide.
 *
 * This file pins the first three at the sanitiser, and the collision at the path
 * builder, because those are two different mechanisms: cleaning makes a *single*
 * name safe, and the path builder is what makes two safe names distinct.
 */
afterEach(() => {})

describe('attachment filename sanitising', () => {
  it('strips directory components so a traversal attempt becomes a plain name', () => {
    // The ticket's own sample. What matters is not the exact spelling but that no
    // separator survives: a `..` that reaches `path.join` is a write outside the
    // attachment root, whatever the rest of the name says.
    expect(sanitiseAttachmentFilename('../../evil.exe', 'fallback')).toBe('evil.exe')
    expect(sanitiseAttachmentFilename('..\\..\\evil.exe', 'fallback')).toBe('evil.exe')
    expect(sanitiseAttachmentFilename('/etc/passwd', 'fallback')).toBe('passwd')
    expect(sanitiseAttachmentFilename('C:\\Windows\\system.ini', 'fallback')).toBe('system.ini')
  })

  it('renames a Windows reserved device name instead of writing to a device', () => {
    // `CON`, `NUL`, `COM1` … are device names, not files: writing "CON" opens the
    // console device. The suffix keeps the name recognisable to the user.
    expect(sanitiseAttachmentFilename('CON', 'fallback')).toBe('CON_')
    expect(sanitiseAttachmentFilename('nul', 'fallback')).toBe('nul_')
    expect(sanitiseAttachmentFilename('COM1', 'fallback')).toBe('COM1_')
    expect(sanitiseAttachmentFilename('LPT9', 'fallback')).toBe('LPT9_')
    // Reserved even with an extension: Windows resolves `CON.txt` to the device.
    expect(sanitiseAttachmentFilename('CON.txt', 'fallback')).toBe('CON_.txt')
    expect(sanitiseAttachmentFilename('aux.log', 'fallback')).toBe('aux_.log')
  })

  it('keeps a reserved-looking name that is not actually reserved', () => {
    // A naive `startsWith('CON')` would mangle ordinary words.
    expect(sanitiseAttachmentFilename('CONTRACT.pdf', 'fallback')).toBe('CONTRACT.pdf')
    expect(sanitiseAttachmentFilename('console.txt', 'fallback')).toBe('console.txt')
    expect(sanitiseAttachmentFilename('COM10.txt', 'fallback')).toBe('COM10.txt')
  })

  it('truncates an over-long name and keeps its extension', () => {
    const long = `${'a'.repeat(400)}.pdf`
    const result = sanitiseAttachmentFilename(long, 'fallback')

    expect(result.length).toBeLessThanOrEqual(MAX_ATTACHMENT_FILENAME_LENGTH)
    // The extension is what tells the user a `.pdf` is a PDF, so it is the last
    // thing to sacrifice.
    expect(result.endsWith('.pdf')).toBe(true)
  })

  it('truncates a long name that has no extension', () => {
    const result = sanitiseAttachmentFilename('b'.repeat(400), 'fallback')

    expect(result.length).toBeLessThanOrEqual(MAX_ATTACHMENT_FILENAME_LENGTH)
    expect(result).toBe('b'.repeat(MAX_ATTACHMENT_FILENAME_LENGTH))
  })

  it('replaces characters a Windows path cannot carry', () => {
    expect(sanitiseAttachmentFilename('a<b>c:d"e|f?g*h.txt', 'fallback')).toBe(
      'a_b_c_d_e_f_g_h.txt',
    )
    // Control characters would also break the log line and the UI.
    expect(sanitiseAttachmentFilename('a\u0000b\u001fc.txt', 'fallback')).toBe('a_b_c.txt')
  })

  it('drops the trailing dots and spaces Windows silently strips', () => {
    // Windows would store `report.pdf` for `report.pdf. ` and then the next file
    // named `report.pdf` would collide with something the user cannot see.
    expect(sanitiseAttachmentFilename('report.pdf. ', 'fallback')).toBe('report.pdf')
    expect(sanitiseAttachmentFilename('  spaced.txt  ', 'fallback')).toBe('spaced.txt')
  })

  it('falls back when nothing usable is left', () => {
    // A null filename is a real case: the detail's `filename` is nullable (V-001 §4),
    // and `mail.repo` stores `''` for it.
    expect(sanitiseAttachmentFilename(null, 'attachment')).toBe('attachment')
    expect(sanitiseAttachmentFilename('', 'attachment')).toBe('attachment')
    expect(sanitiseAttachmentFilename('   ', 'attachment')).toBe('attachment')
    // Only separators and dots clean down to nothing.
    expect(sanitiseAttachmentFilename('../..', 'attachment')).toBe('attachment')
    expect(sanitiseAttachmentFilename('.', 'attachment')).toBe('attachment')
    expect(sanitiseAttachmentFilename('..', 'attachment')).toBe('attachment')
  })

  it('never returns a value containing a path separator', () => {
    // The property the rest of the module relies on. Stated as a property because
    // the individual cases above are a sample, not an exhaustive grammar.
    const samples = [
      'a/b',
      'a\\b',
      '../../../etc/passwd',
      '..%2f..%2fevil',
      'x\u0000/y\\z',
      'CON/../../evil.exe',
    ]
    for (const sample of samples) {
      const result = sanitiseAttachmentFilename(sample, 'attachment')
      expect(result).not.toContain('/')
      expect(result).not.toContain('\\')
      expect(result).not.toBe('.')
      expect(result).not.toBe('..')
      expect(result.length).toBeGreaterThan(0)
    }
  })
})

const ROOT = join('C:', 'userData', 'attachments')

describe('attachment paths stay inside the attachment root', () => {
  it('puts a downloaded file under attachments/<emailId>/', () => {
    // The ticket's second checkbox, literally.
    const result = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: 'invoice.pdf',
      takenPaths: [],
    })

    expect(result).toBe(join(ROOT, 'email-1', 'att-1-invoice.pdf'))
  })

  it('refuses to build a path outside the root even when the raw name traverses', () => {
    // The sanitiser should have removed the `..` — this asserts the *builder* does not
    // depend on that. A sanitiser with a hole must not become a filesystem write.
    const result = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: '../../evil.exe',
      takenPaths: [],
    })

    expect(relative(resolve(ROOT), resolve(result))).toBe(join('email-1', 'att-1-evil.exe'))
    expect(result.startsWith(resolve(ROOT))).toBe(true)
  })

  it('separates two attachments that clean to the same name', () => {
    // 同名冲突: two mails legitimately attach `invoice.pdf`, and a mail can attach it
    // twice. The provider id already disambiguates, but a *retry* after a partial
    // write must not land on a different file than the row records.
    const first = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: 'invoice.pdf',
      takenPaths: [],
    })
    const second = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-2',
      filename: 'invoice.pdf',
      takenPaths: [],
    })

    expect(first).not.toBe(second)
  })

  it('suffixes a name that collides with a file already on disk', () => {
    // A re-download of the *same* attachment can find its previous file still there —
    // a partial write, or a row whose `done` status was lost. Overwriting it would be
    // survivable, but the archive would then hold bytes no row describes if the new
    // download failed halfway.
    const taken = [join(ROOT, 'email-1', 'att-1-invoice.pdf')]
    const result = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: 'invoice.pdf',
      takenPaths: taken,
    })

    expect(result).toBe(join(ROOT, 'email-1', 'att-1-invoice (2).pdf'))
    expect(taken).not.toContain(result)
  })

  it('keeps suffixing until a free name is found', () => {
    const taken = [
      join(ROOT, 'email-1', 'att-1-invoice.pdf'),
      join(ROOT, 'email-1', 'att-1-invoice (2).pdf'),
    ]
    const result = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: 'invoice.pdf',
      takenPaths: taken,
    })

    expect(result).toBe(join(ROOT, 'email-1', 'att-1-invoice (3).pdf'))
  })

  it('reports an exhausted collision space instead of looping', () => {
    // The bound exists because `takenPaths` is caller-supplied data, and a bug there (or a
    // directory genuinely holding 1000 copies) must not spin forever inside a click handler.
    // Reaching this state needs 1000 already-claimed paths, so it is built rather than
    // written out.
    const taken = Array.from({ length: 1_000 }, (_, index) =>
      index === 0
        ? join(ROOT, 'email-1', 'att-1-invoice.pdf')
        : join(ROOT, 'email-1', `att-1-invoice (${String(index + 1)}).pdf`),
    )

    expect(() =>
      buildAttachmentPath({
        root: ROOT,
        emailId: 'email-1',
        attachmentId: 'att-1',
        filename: 'invoice.pdf',
        takenPaths: taken,
      }),
    ).toThrow(expect.objectContaining({ code: 'STORAGE_ERROR' }))
  })

  it('uses the attachment id as the fallback name when the sender gave none', () => {
    const result = buildAttachmentPath({
      root: ROOT,
      emailId: 'email-1',
      attachmentId: 'att-1',
      filename: null,
      takenPaths: [],
    })

    // `att-1-att-1` would be silly; the fallback is the bare id.
    expect(result).toBe(join(ROOT, 'email-1', 'att-1-attachment'))
  })

  it('keeps the whole path inside the classic Windows limit', () => {
    // Measured 2026-11-16: `LongPathsEnabled` defaults to **0** on Windows, so a path over
    // 260 characters fails to write on a stock machine even though this dev box has the
    // switch on. The 120-character filename cap alone is not enough — it does not know how
    // long the `userData` root is — so the builder budgets against the *whole* path.
    //
    // The temporary `<target>.<pid>.part` is the longest name this module ever writes, and
    // it is what a failure here would break: the rename would never run and every large
    // attachment would fail with STORAGE_ERROR for a reason the message could not explain.
    const deepRoot = 'C:\\Users\\mlpok\\AppData\\Roaming\\resend-local-mail-client\\attachments'
    const result = buildAttachmentPath({
      root: deepRoot,
      emailId: 'a'.repeat(36),
      attachmentId: 'b'.repeat(36),
      filename: `${'x'.repeat(400)}.pdf`,
      takenPaths: [],
    })

    // `<pid>.part` is at most `\\.4294967295.part` = 17 characters.
    const longestTemporary = `${result}.4294967295.part`
    expect(longestTemporary.length).toBeLessThanOrEqual(260)
    // And the extension still survives, because that is what tells the user it is a PDF.
    expect(result.endsWith('.pdf')).toBe(true)
  })

  it('refuses a root so deep that no filename could fit, rather than returning one that cannot be written', () => {
    // Measured 2026-11-16: a 203-character root leaves a budget below 1. Clamping it to 1
    // produced a 279-character path that `CreateFileW` rejects — so the download "succeeded"
    // in building a path and then failed at the write, with a message that blamed storage
    // rather than the directory depth. There is no recovery from a path the filesystem
    // cannot accept, so the honest answer is a refusal that names the real cause.
    expect(() =>
      buildAttachmentPath({
        root: `C:\\${'d'.repeat(203)}`,
        emailId: 'a'.repeat(36),
        attachmentId: 'b'.repeat(36),
        filename: 'x.pdf',
        takenPaths: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'STORAGE_ERROR' }))
  })

  it('rejects an email id that could escape the root', () => {
    // The email id comes from the database, which came from the provider. It is
    // UUID-shaped there, but the builder is the last line and does not assume it.
    // Asserting the *code* rather than the copy: the message is user-facing Chinese
    // that may be reworded, and §8 routes `STORAGE_ERROR` to its own dialog.
    expect(() =>
      buildAttachmentPath({
        root: ROOT,
        emailId: '../..',
        attachmentId: 'att-1',
        filename: 'a.txt',
        takenPaths: [],
      }),
    ).toThrow(AppErrorException)
    expect(() =>
      buildAttachmentPath({
        root: ROOT,
        emailId: '../..',
        attachmentId: 'att-1',
        filename: 'a.txt',
        takenPaths: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'STORAGE_ERROR' }))
  })

  it('assertInsideRoot accepts a child and rejects a sibling or the root itself', () => {
    expect(() => assertInsideRoot(ROOT, join(ROOT, 'email-1', 'a.txt'))).not.toThrow()
    expect(() => assertInsideRoot(ROOT, join(ROOT, '..', 'a.txt'))).toThrow(
      expect.objectContaining({ code: 'STORAGE_ERROR' }),
    )
    // A sibling whose name merely starts with the root's must not pass either.
    expect(() => assertInsideRoot(ROOT, `${ROOT}-evil\\a.txt`)).toThrow(
      expect.objectContaining({ code: 'STORAGE_ERROR' }),
    )
    // Reaching the root itself would mean writing a directory's own entry.
    expect(() => assertInsideRoot(ROOT, ROOT)).toThrow(
      expect.objectContaining({ code: 'STORAGE_ERROR' }),
    )
  })
})

// ------------------------------------------------------------- the download service

/** A directory that is removed after the file, like the db helper does. */
const directories: string[] = []
afterEach(() => {
  cleanupDatabases()
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
})

function temporaryRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mail-attach-'))
  directories.push(directory)
  return join(directory, 'attachments')
}

const PDF_BYTES = new Uint8Array([37, 80, 68, 70]) // %PDF

function inboundDetail(overrides: Partial<InboundDetail> = {}): InboundDetail {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    cc: [],
    bcc: [],
    subject: 'With an attachment',
    createdAt: '2026-11-08T11:00:00.000Z',
    attachmentCount: 1,
    html: null,
    text: 'body',
    headers: null,
    receivedFor: ['a@inbox.example.test'],
    attachments: [
      {
        id: 'ra-1',
        filename: 'invoice.pdf',
        size: PDF_BYTES.byteLength,
        contentType: 'application/pdf',
        contentId: null,
        disposition: 'attachment',
      },
    ],
    rawDownload: null,
    ...overrides,
  }
}

/**
 * One fake for the two things a download needs: a signed URL from the provider, and the
 * bytes behind it.
 *
 * The URL is versioned (`?v=1`), so a test can prove a *refreshed* URL was actually
 * used rather than the original one being retried. That is the difference between
 * "expiry self-heals" and "the retry happened to succeed".
 */
function downloader(options: {
  /** Which URL versions answer with a refusal. 1 = the first signed URL is stale. */
  refuseVersions?: number[]
  /** When set, every attempt for this attachment throws at the transport level. */
  transportFails?: boolean
  bytes?: Uint8Array
} = {}) {
  const refused = new Set(options.refuseVersions ?? [])
  const bytes = options.bytes ?? PDF_BYTES
  const requested: string[] = []

  const provider = {
    async getInboundAttachment(emailId: string, attachmentId: string) {
      // Each call issues a new signed URL, exactly as `attachments.get` does (V-008:
      // every call signs a fresh 1-hour window).
      return {
        id: attachmentId,
        filename: 'invoice.pdf',
        size: bytes.byteLength,
        contentType: 'application/pdf',
        disposition: 'attachment' as const,
        downloadUrl: `https://fake.invalid/${emailId}/${attachmentId}?v=${String(requested.length + 1)}`,
        expiresAt: '2026-11-08T13:00:00.000Z',
      }
    },
  } as unknown as Pick<InboundProvider, 'getInboundAttachment'>

  const fetch: AttachmentHttpFetch = async (url) => {
    requested.push(url)
    if (options.transportFails === true) {
      throw new AppErrorException('NETWORK_ERROR', '下载超时。')
    }
    const version = Number(new URL(url).searchParams.get('v'))
    if (refused.has(version)) {
      return { ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    }
  }

  return { provider, fetch, requested }
}

interface ServiceHarness {
  service: ReturnType<typeof createAttachmentService>
  root: string
  /** The seeded mail's local id, or the attachment's, for brevity in assertions. */
  emailId: string
  attachmentId: string
  downloaded: ReturnType<typeof downloader>
  repository: ReturnType<typeof createAttachmentRepository>
}

function serviceHarness(options: {
  downloaderOptions?: Parameters<typeof downloader>[0]
  shell?: { showItemInFolder(path: string): void }
  detail?: Partial<InboundDetail>
  /** Pins the re-sign budget; omitted means the service's own default (spec B-06's 3). */
  refreshAttempts?: number
  /** Runs before the service is built, so a test can seed a file on disk. */
  beforeService?: (root: string) => void
} = {}): ServiceHarness {
  const database = freshDatabase('mail-attach-svc-')
  const root = temporaryRoot()
  options.beforeService?.(root)

  const mail = createMailRepository({ database, now: () => new Date('2026-11-08T12:00:00.000Z') })
  const saved = mail.saveInbound(inboundDetail(options.detail))
  const repository = createAttachmentRepository({ database })
  const downloaded = downloader(options.downloaderOptions ?? {})
  const attachmentId = repository.listForEmail(saved.id)[0]!.id

  const service = createAttachmentService({
    root,
    repository,
    provider: async () =>
      downloaded.provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
    fetch: downloaded.fetch,
    shell: options.shell ?? { showItemInFolder: () => {} },
    ...(options.refreshAttempts === undefined
      ? {}
      : { refreshAttempts: options.refreshAttempts }),
  })

  return {
    service,
    root,
    emailId: saved.id,
    attachmentId,
    downloaded,
    repository,
  }
}

describe('attachment download', () => {
  it('saves the file under attachments/<emailId>/ and marks the row done', async () => {
    // The ticket's second checkbox: 下载成功文件位于 `attachments/<emailId>/`.
    const harness = serviceHarness()

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    const expectedDirectory = join(harness.root, harness.emailId)
    expect(resolve(result.localPath).startsWith(resolve(expectedDirectory))).toBe(true)
    expect(existsSync(result.localPath)).toBe(true)
    expect(new Uint8Array(readFileSync(result.localPath))).toEqual(PDF_BYTES)

    const row = harness.repository.findById(harness.attachmentId)
    expect(row).toMatchObject({ downloadStatus: 'done', localPath: result.localPath })
  })

  it('names the file with the attachment id and the sender filename', async () => {
    const harness = serviceHarness()
    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(result.localPath).toBe(
      join(harness.root, harness.emailId, 'ra-1-invoice.pdf'),
    )
  })

  it('re-downloads a done attachment without creating a second copy', async () => {
    // Clicking download twice must be idempotent: the row already names a file.
    const harness = serviceHarness()

    const first = await harness.service.download({ attachmentId: harness.attachmentId })
    const second = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(second.localPath).toBe(first.localPath)
    expect(harness.downloaded.requested).toHaveLength(1)
  })

  it('re-signs the URL once when the first link is refused, then succeeds', async () => {
    // V-008 §3: an expired signed URL is not terminal — "自动重签一次再重试". The
    // refusal is on version 1 only, so a success proves version 2 was fetched.
    const harness = serviceHarness({ downloaderOptions: { refuseVersions: [1] } })

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(harness.downloaded.requested).toEqual([
      'https://fake.invalid/re-1/ra-1?v=1',
      'https://fake.invalid/re-1/ra-1?v=2',
    ])
    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('done')
    expect(existsSync(result.localPath)).toBe(true)
  })

  it("gives a flaky link the spec's three retries before giving up", async () => {
    // spec B-06's "失败重试 3 次": four requests in total (the first plus three refreshes).
    // V-008 §3's "重签一次" is about a refusal never being terminal on the first try, not
    // about capping the budget — the two read together, not against each other.
    //
    // Refusals on versions 1-3 mean the *fourth* signed URL succeeds. That is the assertion:
    // a single re-sign would have given up here, which is exactly what the spec forbids.
    const harness = serviceHarness({ downloaderOptions: { refuseVersions: [1, 2, 3] } })

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(harness.downloaded.requested).toHaveLength(4)
    expect(result.localPath).toBeTruthy()
    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('done')
  })

  it('gives up after four failed attempts, which is three retries', async () => {
    // The other end of the same budget: everything refused means it stops at four requests
    // rather than looping, and lands on the retryable `failed` state.
    const harness = serviceHarness({
      downloaderOptions: { refuseVersions: [1, 2, 3, 4, 5] },
    })

    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_FAILED' })

    expect(harness.downloaded.requested).toHaveLength(4)
    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('failed')
  })

  it('fails after the refreshed link is refused too, and leaves a retry entry', async () => {
    // The ticket's third checkbox: "签名 URL 过期后重取一次再失败，状态落 failed 并保留可
    // 重试入口". The single-re-sign reading is asserted explicitly here by pinning the
    // budget to 1, which is the strictest interpretation of V-008 §3.
    const harness = serviceHarness({
      downloaderOptions: { refuseVersions: [1, 2] },
      refreshAttempts: 1,
    })

    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_FAILED' })

    const row = harness.repository.findById(harness.attachmentId)
    expect(row).toMatchObject({ downloadStatus: 'failed', localPath: null })
    expect(row?.errorMessage).toBeTruthy()
    // One refresh only, so two requests: a third would be a second re-sign.
    expect(harness.downloaded.requested).toHaveLength(2)
  })

  it('does not refresh when the transport itself failed', async () => {
    // A timeout is §8's offline bucket; a new URL cannot fix it. Refreshing here would
    // spend the budget on the wrong fault and delay telling the user they are offline.
    const harness = serviceHarness({
      downloaderOptions: { transportFails: true },
    })

    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' })

    expect(harness.downloaded.requested).toHaveLength(1)
    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('failed')
  })

  it('retries a failed attachment on the next attempt', async () => {
    // "保留可重试入口" means the same call works later. A second service with a healthy
    // downloader proves the row is not stuck. The budget is pinned to 1 so the first service
    // exhausts it — otherwise the default three retries would succeed within the same call,
    // which is the point of the next test rather than this one.
    const failing = serviceHarness({
      downloaderOptions: { refuseVersions: [1, 2] },
      refreshAttempts: 1,
    })
    await expect(
      failing.service.download({ attachmentId: failing.attachmentId }),
    ).rejects.toBeTruthy()

    // The same repository, a downloader that no longer refuses: the row must be usable.
    const healthy = downloader()
    const retryService = createAttachmentService({
      root: failing.root,
      repository: failing.repository,
      provider: async () =>
        healthy.provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: healthy.fetch,
      shell: { showItemInFolder: () => {} },
    })

    const result = await retryService.download({ attachmentId: failing.attachmentId })
    expect(failing.repository.findById(failing.attachmentId)).toMatchObject({
      downloadStatus: 'done',
      localPath: result.localPath,
    })
  })

  it('refuses an unknown attachment without touching the filesystem', async () => {
    const harness = serviceHarness()

    await expect(harness.service.download({ attachmentId: 'nope' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    })
    expect(harness.downloaded.requested).toEqual([])
  })

  it('keeps the raw traversal name off the filesystem', async () => {
    // The ticket's first checkbox, end to end: `../../evil.exe` must land *inside* the
    // mail's directory, under a cleaned name.
    const harness = serviceHarness({
      detail: {
        attachments: [
          {
            id: 'ra-evil',
            filename: '../../evil.exe',
            size: 4,
            contentType: 'application/octet-stream',
            contentId: null,
            disposition: 'attachment',
          },
        ],
      },
    })

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(result.localPath).toBe(join(harness.root, harness.emailId, 'ra-evil-evil.exe'))
    const escaped = resolve(harness.root, '..', '..', 'evil.exe')
    expect(existsSync(escaped)).toBe(false)
  })

  it('does not overwrite a file no row claims', async () => {
    // 同名冲突, in the form that can actually happen here: the id prefix already
    // separates two rows, so the real collision is an **orphan** — a file left at the
    // target path by a crash between the write and the `done` update, or a restore from
    // an older backup. Overwriting it would destroy bytes whose row is gone, and the
    // user cannot recover them.
    let target = ''
    const harness = serviceHarness({
      beforeService: () => {},
      detail: {
        attachments: [
          {
            id: 'ra-1',
            filename: 'invoice.pdf',
            size: 4,
            contentType: 'application/pdf',
            contentId: null,
            disposition: 'attachment',
          },
        ],
      },
    })
    // The path the first attempt would take, created *before* the download.
    target = join(harness.root, harness.emailId, 'ra-1-invoice.pdf')
    mkdirSync(join(harness.root, harness.emailId), { recursive: true })
    writeFileSync(target, 'ORPHAN')

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(result.localPath).not.toBe(target)
    expect(result.localPath).toBe(
      join(harness.root, harness.emailId, 'ra-1-invoice (2).pdf'),
    )
    // The orphan is untouched and the new file has the real bytes.
    expect(readFileSync(target, 'utf8')).toBe('ORPHAN')
    expect(new Uint8Array(readFileSync(result.localPath))).toEqual(PDF_BYTES)
  })

  it('steps past more than one orphan instead of overwriting the second', async () => {
    // Two orphans in a row is reachable: the first crash left `ra-1-invoice.pdf`, a second
    // left `ra-1-invoice (2).pdf`, and no row ever claimed either. A resolver that only
    // skips one would return `(2)` — which is occupied — and the rename would destroy it.
    // That is the same bug as the single-orphan case, just one iteration further out.
    const harness = serviceHarness({
      detail: {
        attachments: [
          {
            id: 'ra-1',
            filename: 'invoice.pdf',
            size: 4,
            contentType: 'application/pdf',
            contentId: null,
            disposition: 'attachment',
          },
        ],
      },
    })
    const directory = join(harness.root, harness.emailId)
    mkdirSync(directory, { recursive: true })
    const first = join(directory, 'ra-1-invoice.pdf')
    const second = join(directory, 'ra-1-invoice (2).pdf')
    writeFileSync(first, 'ORPHAN-1')
    writeFileSync(second, 'ORPHAN-2')

    const result = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(result.localPath).toBe(join(directory, 'ra-1-invoice (3).pdf'))
    // Both orphans survive untouched.
    expect(readFileSync(first, 'utf8')).toBe('ORPHAN-1')
    expect(readFileSync(second, 'utf8')).toBe('ORPHAN-2')
  })

  it('reuses its own recorded path instead of suffixing forever', async () => {
    // The counterpart to the orphan case: a `done` row's own file must be reused, not
    // treated as a collision with itself. Otherwise every download makes a new copy.
    const harness = serviceHarness()
    const first = await harness.service.download({ attachmentId: harness.attachmentId })
    const second = await harness.service.download({ attachmentId: harness.attachmentId })

    expect(second.localPath).toBe(first.localPath)
  })

  it('clears a previous failure message when a retry succeeds', async () => {
    const harness = serviceHarness({
      downloaderOptions: { refuseVersions: [1, 2, 3, 4] },
      refreshAttempts: 1,
    })
    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toBeTruthy()

    const healthy = downloader()
    const retryService = createAttachmentService({
      root: harness.root,
      repository: harness.repository,
      provider: async () =>
        healthy.provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: healthy.fetch,
      shell: { showItemInFolder: () => {} },
    })
    await retryService.download({ attachmentId: harness.attachmentId })

    expect(harness.repository.findById(harness.attachmentId)?.errorMessage).toBeNull()
  })

  it('leaves no temporary file behind when the write fails', async () => {
    // A failed write used to leave `<target>.<pid>.part` next to it, so a mail with a
    // persistently failing disk grew a `.part` per attempt. Asserted by listing the
    // directory: the presence of *any* `.part` is the failure.
    const harness = serviceHarness()
    // Make the target directory a *file*, so `mkdir` fails and the write cannot happen.
    mkdirSync(harness.root, { recursive: true })
    writeFileSync(join(harness.root, harness.emailId), 'not a directory')

    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'STORAGE_ERROR' })

    const directory = harness.root
    const leftovers = readdirSync(directory).filter((name) => name.endsWith('.part'))
    expect(leftovers).toEqual([])
    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('failed')
  })

  it('bounds the body read, not just the request', async () => {
    // A CDN can answer 200 and then stall mid-body. An earlier version wrapped only the
    // `fetch` call, so `arrayBuffer()` could hang forever and the renderer's "downloading"
    // state never resolved — exactly what the timeout exists to prevent.
    const harness = serviceHarness()
    const hanging = createAttachmentService({
      root: harness.root,
      repository: harness.repository,
      provider: async () =>
        downloader().provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: async () => ({
        ok: true,
        status: 200,
        // Never settles: the test would hang without the bound.
        arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
      }),
      shell: { showItemInFolder: () => {} },
      timeoutMs: 30,
    })

    await expect(
      hanging.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' })

    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('failed')
  })

  it('records a failure when the body read itself fails', async () => {
    // A CDN can answer 200 and then drop the connection mid-body. That is still a
    // download failure, and the row must not stay `pending` — otherwise the UI shows a
    // progress state that will never finish.
    const harness = serviceHarness()
    const failing = createAttachmentService({
      root: harness.root,
      repository: harness.repository,
      provider: async () =>
        downloader().provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => {
          throw new AppErrorException('NETWORK_ERROR', '响应体读取中断。')
        },
      }),
      shell: { showItemInFolder: () => {} },
    })

    await expect(
      failing.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' })

    expect(harness.repository.findById(harness.attachmentId)).toMatchObject({
      downloadStatus: 'failed',
    })
  })

  it('records a failure when the provider cannot sign a URL', async () => {
    // The provider call is the *first* thing a download does, so a revoked key or a
    // deleted mail fails here. The row must still end up `failed` rather than `pending`.
    const harness = serviceHarness()
    const failing = createAttachmentService({
      root: harness.root,
      repository: harness.repository,
      provider: async () => {
        throw new AppErrorException('AUTH_INVALID', 'Key 已失效。')
      },
      fetch: downloader().fetch,
      shell: { showItemInFolder: () => {} },
    })

    await expect(
      failing.download({ attachmentId: harness.attachmentId }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID' })

    expect(harness.repository.findById(harness.attachmentId)?.downloadStatus).toBe('failed')
  })

  it('never puts a filename, a path or a signed URL in the log', async () => {    // §7 invariant 1 covers credentials, but a signed URL *is* a credential for one hour
    // and a sender-controlled filename can carry newlines and control characters into a
    // JSON line. The log line names the local row id and nothing else derived from the
    // mail, which is also what makes a log safe to paste into a bug report.
    const records: unknown[] = []
    const harness = serviceHarness({ downloaderOptions: { transportFails: true } })
    const logging = createAttachmentService({
      root: harness.root,
      repository: harness.repository,
      provider: async () =>
        downloader().provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: downloader({ transportFails: true }).fetch,
      shell: { showItemInFolder: () => {} },
      logger: { warn: (fields) => records.push(fields) },
    })

    await expect(
      logging.download({ attachmentId: harness.attachmentId }),
    ).rejects.toBeTruthy()

    const serialised = JSON.stringify(records)
    expect(serialised).toContain(harness.attachmentId)
    expect(serialised).not.toContain('invoice.pdf')
    expect(serialised).not.toContain('fake.invalid')
    expect(serialised).not.toContain(harness.root.replace(/\\/g, '\\\\'))
  })
})

describe('attachment reveal', () => {
  it('only asks the shell to show the file, never opens it', async () => {
    // The ticket: "`reveal` 只调 `shell.showItemInFolder`，不执行文件". Asserting the
    // absence of every other shell method is the point — a future "helpful" `openPath`
    // would be a security regression, not a feature.
    const calls: string[] = []
    const shell = {
      showItemInFolder: (path: string) => calls.push(`showItemInFolder:${path}`),
      openPath: () => {
        throw new Error('reveal must never open a file')
      },
      openExternal: () => {
        throw new Error('reveal must never open a URL')
      },
    }
    const harness = serviceHarness({ shell })
    const downloaded = await harness.service.download({ attachmentId: harness.attachmentId })

    harness.service.reveal({ attachmentId: harness.attachmentId })

    expect(calls).toEqual([`showItemInFolder:${downloaded.localPath}`])
  })

  it('refuses to reveal a file that was never downloaded', () => {
    const harness = serviceHarness()
    expect(() => harness.service.reveal({ attachmentId: harness.attachmentId })).toThrow(
      expect.objectContaining({ code: 'ATTACHMENT_FAILED' }),
    )
  })

  it('refuses to reveal a row whose file has vanished from disk', async () => {
    // The row says `done` but the bytes are gone (a manual delete, a restore from an
    // older backup). Showing an item in a folder makes Explorer select nothing.
    const harness = serviceHarness()
    const result = await harness.service.download({ attachmentId: harness.attachmentId })
    rmSync(result.localPath)

    expect(() => harness.service.reveal({ attachmentId: harness.attachmentId })).toThrow(
      expect.objectContaining({ code: 'ATTACHMENT_FAILED' }),
    )
  })

  it('refuses an unknown attachment', () => {
    const harness = serviceHarness()
    expect(() => harness.service.reveal({ attachmentId: 'nope' })).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    )
  })

  it('still reveals a file when a later re-download failed', async () => {
    // `markFailed` deliberately keeps `local_path`, because the bytes from the earlier
    // success are still on disk. Gating `reveal` on `downloadStatus === 'done'` contradicted
    // that: the row held a valid path and reveal refused it with "还没下载到本机" — a lie the
    // user can disprove by opening the folder themselves.
    const calls: string[] = []
    const harness = serviceHarness({
      shell: { showItemInFolder: (path) => calls.push(path) },
    })
    const downloaded = await harness.service.download({ attachmentId: harness.attachmentId })

    // A re-download that fails, as the stale-URL path does.
    harness.repository.markFailed({ id: harness.attachmentId, message: '网络中断' })
    expect(harness.repository.findById(harness.attachmentId)).toMatchObject({
      downloadStatus: 'failed',
      localPath: downloaded.localPath,
    })

    harness.service.reveal({ attachmentId: harness.attachmentId })
    expect(calls).toEqual([downloaded.localPath])
  })
})

describe('attachment audit', () => {
  /** A migrated database plus the real audit writer, wired the way `index.ts` does. */
  function freshDatabaseWithAudit() {
    const database = freshDatabase('mail-attach-audit-')
    const audit = createAuditWriter({ database })
    return { database, audit }
  }

  function serviceHarnessWithAudit(
    database: ReturnType<typeof freshDatabase>,
    downloaderOptions: Parameters<typeof downloader>[0] = {},
    refreshAttempts?: number,
  ) {
    const root = temporaryRoot()
    const mail = createMailRepository({
      database,
      now: () => new Date('2026-11-08T12:00:00.000Z'),
    })
    const saved = mail.saveInbound(inboundDetail())
    const repository = createAttachmentRepository({ database })
    const downloaded = downloader(downloaderOptions)
    const audit = createAuditWriter({ database })

    const service = createAttachmentService({
      root,
      repository,
      provider: async () =>
        downloaded.provider as unknown as Pick<InboundProvider, 'getInboundAttachment'>,
      fetch: downloaded.fetch,
      shell: { showItemInFolder: () => {} },
      audit,
      ...(refreshAttempts === undefined ? {} : { refreshAttempts }),
    })

    return {
      service,
      root,
      emailId: saved.id,
      attachmentId: repository.listForEmail(saved.id)[0]!.id,
    }
  }

  it('records a successful download in audit_logs', async () => {
    // §7.9 is a security invariant ("违反任意一条即为缺陷"): every write is audited. A
    // download writes a *file* outside the database, which is precisely the kind of action
    // an audit trail exists for.
    const { database } = freshDatabaseWithAudit()
    const harness = serviceHarnessWithAudit(database)

    await harness.service.download({ attachmentId: harness.attachmentId })

    const rows = database
      .prepare('SELECT action, actor, target, result FROM audit_logs')
      .all() as { action: string; actor: string; target: string; result: string }[]
    expect(rows).toEqual([
      {
        action: 'attachment.download',
        actor: 'user',
        target: harness.attachmentId,
        result: 'ok',
      },
    ])
  })

  it('records a refused download as a failed audit row', async () => {
    // "We tried and could not" is as worth auditing as "we did", and `result` is the column
    // for the distinction.
    const { database } = freshDatabaseWithAudit()
    const harness = serviceHarnessWithAudit(database, { refuseVersions: [1, 2] }, 1)

    await expect(
      harness.service.download({ attachmentId: harness.attachmentId }),
    ).rejects.toBeTruthy()

    const rows = database.prepare('SELECT action, target, result FROM audit_logs').all() as {
      action: string
      target: string
      result: string
    }[]
    expect(rows).toEqual([
      { action: 'attachment.download', target: harness.attachmentId, result: 'failed' },
    ])
  })

  it('names only the local row id, never the filename or the URL', async () => {
    // The audit table is a durable record and `target` is free text. A sender-controlled
    // filename or a signed URL there would outlive the mail it describes.
    const { database } = freshDatabaseWithAudit()
    const harness = serviceHarnessWithAudit(database)

    await harness.service.download({ attachmentId: harness.attachmentId })

    const rows = database.prepare('SELECT target FROM audit_logs').all() as { target: string }[]
    expect(rows).toHaveLength(1)
    for (const row of rows) {
      expect(row.target).toBe(harness.attachmentId)
      expect(row.target).not.toContain('invoice.pdf')
      expect(row.target).not.toContain('http')
    }
  })
})
