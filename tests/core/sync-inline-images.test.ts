import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createSyncRunner, type SyncRunOutcome } from '../../src/main/core/sync/runner'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import {
  createFakeProvider,
  type FakeAttachmentSeed,
  type FakeInboundSeed,
} from '../../src/main/resend/fake-provider'
import type { InlineImageFetch } from '../../src/main/core/sync/inline-images'
import type { InboundAttachmentRef, InboundProvider } from '../../src/main/resend/provider'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-05 wired into the sync round.
 *
 * The pure inliner is covered in `tests/core/inline-images.test.ts`; what is asserted
 * here is the part the ticket actually promises the user:
 *
 *  - a mail whose body has a `cid:` image is **archived** with the image inlined;
 *  - an image that was skipped leaves a **marker** the archive can report, rather
 *    than a silently broken `<img>`;
 *  - a failed download still lands the mail as `sync_status='complete'` — "下载失败不
 *    阻塞入库" — with the original `cid:` reference preserved;
 *  - a remote image is never touched, and never fetched.
 *
 * Downstream (B-10) renders the archived HTML inside an `img-src data:` CSP, so a
 * `cid:` that survived this stage is an image the user cannot see. That is why the
 * skip marker matters: it is the only way the UI can explain the gap.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

/** The four bytes of a PNG signature. `iVBORw==` is their base64, derived by hand. */
const PNG_BYTES = new Uint8Array([137, 80, 78, 71])

function mail(overrides: Partial<FakeInboundSeed> = {}): FakeInboundSeed {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    subject: 'With an inline image',
    createdAt: '2026-11-07T11:00:00.000Z',
    text: 'body',
    ...overrides,
  }
}

function inlineAttachment(overrides: Partial<FakeAttachmentSeed> = {}): FakeAttachmentSeed {
  return {
    id: 'ra-inline',
    filename: 'logo.png',
    size: PNG_BYTES.byteLength,
    contentType: 'image/png',
    contentId: 'logo@example.test',
    disposition: 'inline',
    ...overrides,
  }
}

interface HarnessOptions {
  inbound?: FakeInboundSeed[]
  /** Bytes per attachment id; an id that is absent makes the download fail. */
  bytes?: Record<string, Uint8Array>
  /** `null` builds a runner with no inliner at all. */
  downloader?: InlineImageFetch | null
  /** An explicit inliner, overriding {@link HarnessOptions.downloader}. */
  inlineImages?: InlineImageFetch
  /** Wraps the provider so a test can observe the calls the runner makes. */
  inspect?: (provider: InboundProvider) => void
}

interface Harness {
  database: MailDatabase
  /** The attachment ids the inliner was asked for, in order. */
  asked: string[]
  run: () => Promise<SyncRunOutcome>
}

/** Builds a runner over an existing database, so a test can own the connection. */
function harnessOn(database: MailDatabase, options: HarnessOptions = {}): () => Promise<SyncRunOutcome> {
  let counter = 0
  const repository = createMailRepository({
    database,
    now: NOW,
    newId: () => {
      counter += 1
      return `local-${String(counter)}`
    },
  })
  const provider = createFakeProvider({ inbound: options.inbound ?? [] })
  options.inspect?.(provider)

  const asked: string[] = []
  const defaultFetcher: InlineImageFetch = {
    async fetch(attachment: InboundAttachmentRef) {
      asked.push(attachment.id)
      const bytes = options.bytes?.[attachment.id]
      if (bytes === undefined) throw new Error('no bytes for this attachment')
      return bytes
    },
  }
  const inlineImages =
    options.inlineImages ?? (options.downloader === null ? undefined : (options.downloader ?? defaultFetcher))

  const runner = createSyncRunner({
    provider,
    repository,
    syncState: createSyncStateRepository({ database, now: NOW }),
    pageSize: 50,
    retry: async () => {},
    ...(inlineImages === undefined ? {} : { inlineImages }),
  })
  return () => runner.run({ full: false })
}

function harness(options: HarnessOptions = {}): Harness {
  const database = freshDatabase('mail-inline-')
  const asked: string[] = []
  // `harnessOn` owns its own `asked`; this wrapper mirrors the ids a test asserts on
  // by attaching its recorder to the same fetch the default inliner performs.
  const run = harnessOn(database, {
    ...options,
    ...(options.inlineImages === undefined && options.downloader === undefined
      ? {
          inlineImages: {
            async fetch(attachment: InboundAttachmentRef) {
              asked.push(attachment.id)
              const bytes = options.bytes?.[attachment.id]
              if (bytes === undefined) throw new Error('no bytes for this attachment')
              return bytes
            },
          } satisfies InlineImageFetch,
        }
      : {}),
  })
  return { database, asked, run }
}

function emailRow(database: MailDatabase, resendEmailId = 're-1') {
  return database
    .prepare('SELECT * FROM received_emails WHERE resend_email_id = ?')
    .get(resendEmailId) as Record<string, unknown> | undefined
}

function attachmentRows(database: MailDatabase) {
  return database
    .prepare(
      `SELECT resend_attachment_id, download_status, error_message
         FROM attachments ORDER BY resend_attachment_id`,
    )
    .all() as {
    resend_attachment_id: string
    download_status: string
    error_message: string | null
  }[]
}

describe('sync · inlining a cid image', () => {
  it('archives the row before it fetches any image', async () => {
    // `docs/v1-scope.md` §6.2 rule 3: "`cid:` 图片在**入库事务后**下载并转 `data:` URI 存储".
    // The order is load-bearing rather than stylistic: an image that is slow or hung
    // must not delay the row, and the mail is already readable (with its `cid:`
    // references showing as placeholders) while the images resolve.
    //
    // Observed from inside the fetcher: the row must already exist when bytes are
    // requested.
    const database = freshDatabase('mail-inline-')
    let rowsWhenFetched = -1
    const run = harnessOn(database, {
      inbound: [
        mail({
          html: '<img src="cid:logo@example.test">',
          attachments: [inlineAttachment()],
        }),
      ],
      inlineImages: {
        async fetch() {
          rowsWhenFetched = (
            database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }
          ).n
          return PNG_BYTES
        },
      },
    })

    await run()

    expect(rowsWhenFetched).toBe(1)
  })

  it('archives the body with the image already inlined', async () => {
    const { database, asked, run } = harness({
      inbound: [
        mail({
          html: '<p>look</p><img src="cid:logo@example.test">',
          attachments: [inlineAttachment()],
        }),
      ],
      bytes: { 'ra-inline': PNG_BYTES },
    })

    const outcome = await run()

    expect(outcome.state).toBe('ok')
    const html = String(emailRow(database)?.['html_body'])
    expect(html).toBe('<p>look</p><img src="data:image/png;base64,iVBORw==">')
    expect(html).not.toContain('cid:')
    expect(asked).toEqual(['ra-inline'])
    // The attachment itself is still pending its own B-06 download: inlining is a
    // rendering step, not a save.
    expect(attachmentRows(database)[0]?.download_status).toBe('pending')
  })

  it('asks for the html format that keeps cid references', async () => {
    // The API's default is `data_uri` (V-001 §4); under it there is nothing to inline
    // and large images arrive premultiplied into the body. The loop must ask for `cid`.
    const formats: (string | undefined)[] = []
    const { run } = harness({
      inbound: [
        mail({
          html: '<img src="cid:logo@example.test">',
          attachments: [inlineAttachment()],
        }),
      ],
      bytes: { 'ra-inline': PNG_BYTES },
      inspect: (provider) => {
        const original = provider.getInbound.bind(provider)
        provider.getInbound = async (id, options) => {
          formats.push(options?.htmlFormat)
          return original(id, options)
        }
      },
    })

    await run()

    expect(formats).toEqual(['cid'])
  })
})

describe('sync · a skip is recorded, not hidden', () => {
  it('marks an oversized image and keeps the cid reference', async () => {
    const { database, asked, run } = harness({
      inbound: [
        mail({
          html: '<img src="cid:big@example.test">',
          attachments: [
            inlineAttachment({ id: 'ra-big', contentId: 'big@example.test', size: 6 * 1024 * 1024 }),
          ],
        }),
      ],
    })

    await run()

    // The declared size alone is enough: no 6 MB download was attempted.
    expect(asked).toEqual([])
    expect(String(emailRow(database)?.['html_body'])).toBe('<img src="cid:big@example.test">')
    expect(attachmentRows(database)).toEqual([
      { resend_attachment_id: 'ra-big', download_status: 'skipped', error_message: 'too-large' },
    ])
  })

  it('still archives the mail as complete when the download fails', async () => {
    // The ticket's words: "下载失败不阻塞入库（sync_status 仍 complete，保留原始 cid: 引用）".
    const { database, run } = harness({
      inbound: [
        mail({
          html: '<p>body</p><img src="cid:logo@example.test">',
          attachments: [inlineAttachment()],
        }),
      ],
      // No bytes for `ra-inline`, so the fetch rejects.
      bytes: {},
    })

    const outcome = await run()

    expect(outcome.state).toBe('ok')
    expect(outcome.failed).toBe(0)
    const row = emailRow(database)
    expect(row?.['sync_status']).toBe('complete')
    expect(String(row?.['html_body'])).toBe('<p>body</p><img src="cid:logo@example.test">')
    // `skipped`, not `failed`: inlining is a one-time archive step, so this row must
    // not be left in a state B-06 would retry forever. The reason token is what lets
    // the renderer say "下载失败" instead of showing a broken image.
    expect(attachmentRows(database)).toEqual([
      { resend_attachment_id: 'ra-inline', download_status: 'skipped', error_message: 'failed' },
    ])
  })

  it('does not retry a skipped image, because a complete mail is never re-fetched', async () => {
    // The measured consequence of ADR-0003 meeting B-05: `knownIds()` reports every
    // `complete` row, and even a `full` scan only *looks* at known items without
    // re-fetching their detail. So once a mail is archived its `cid:` images are never
    // attempted again, and a skip is final for that mail.
    //
    // That is spec-compliant — B-05 requires "skip and mark", and a failed download
    // leaves the original `cid:` reference — but it is a user-facing limitation worth
    // pinning so nobody assumes a retry exists. Making it retryable is a separate
    // decision (it needs a re-fetch path and a per-attachment retry budget), not
    // something this step should invent.
    const database = freshDatabase('mail-inline-')
    let counter = 0
    const repository = createMailRepository({
      database,
      now: NOW,
      newId: () => {
        counter += 1
        return `local-${String(counter)}`
      },
    })
    const syncState = createSyncStateRepository({ database, now: NOW })
    const inbound = [
      mail({
        html: '<p>body</p><img src="cid:logo@example.test">',
        attachments: [inlineAttachment()],
      }),
    ]

    let wantedToSucceed = false
    let fetchAttempts = 0
    const runRound = (full: boolean) => {
      const runner = createSyncRunner({
        provider: createFakeProvider({ inbound }),
        repository,
        syncState,
        pageSize: 50,
        retry: async () => {},
        inlineImages: {
          async fetch() {
            fetchAttempts += 1
            if (!wantedToSucceed) throw new Error('CDN said no')
            return PNG_BYTES
          },
        },
      })
      return runner.run({ full })
    }

    await runRound(true)
    expect(attachmentRows(database)[0]).toMatchObject({
      download_status: 'skipped',
      error_message: 'failed',
    })

    // The CDN is healthy now, but round 2 never asks: the mail is already archived.
    wantedToSucceed = true
    await runRound(true)

    expect(fetchAttempts).toBe(1)
    expect(attachmentRows(database)[0]).toMatchObject({
      download_status: 'skipped',
      error_message: 'failed',
    })
    expect(String(emailRow(database)?.['html_body'])).toBe(
      '<p>body</p><img src="cid:logo@example.test">',
    )
  })

  it('does not rewrite a remote image and never fetches it', async () => {    const { database, asked, run } = harness({
      inbound: [
        mail({
          html: '<img src="https://tracker.example.test/p.gif"><img src="cid:logo@example.test">',
          attachments: [inlineAttachment()],
        }),
      ],
      bytes: { 'ra-inline': PNG_BYTES },
    })

    await run()

    const html = String(emailRow(database)?.['html_body'])
    expect(html).toContain('https://tracker.example.test/p.gif')
    expect(html).toContain('data:image/png;base64,iVBORw==')
    // Only the cid attachment was fetched; the tracker was not.
    expect(asked).toEqual(['ra-inline'])
  })
})

describe('sync · inlining is optional and stays out of the way', () => {
  it('archives unchanged HTML when no inliner is configured', async () => {
    // The step is an option on the runner, not a hidden dependency: without it the
    // mail still lands, which is what keeps B-02's contract intact.
    const { database, run } = harness({
      inbound: [
        mail({ html: '<img src="cid:logo@example.test">', attachments: [inlineAttachment()] }),
      ],
      downloader: null,
    })

    const outcome = await run()

    expect(outcome.state).toBe('ok')
    expect(String(emailRow(database)?.['html_body'])).toBe('<img src="cid:logo@example.test">')
    // No marker either: nothing was attempted, so nothing is "skipped".
    expect(attachmentRows(database)[0]?.download_status).toBe('pending')
  })

  it('does not touch a mail with no HTML body', async () => {
    const { database, run } = harness({
      inbound: [mail({ html: null, text: 'plain only' })],
      bytes: {},
    })

    await run()

    expect(emailRow(database)?.['html_body']).toBeNull()
  })

  it('leaves the mail complete when the inliner itself throws', async () => {
    // A bug in the inliner must not cost the archive the mail: the body is more
    // valuable than the images, so a thrown fetch is caught and the HTML kept.
    const { database, run } = harness({
      inbound: [
        mail({ html: '<img src="cid:logo@example.test">', attachments: [inlineAttachment()] }),
      ],
      downloader: {
        async fetch() {
          throw new Error('inliner exploded')
        },
      },
    })

    const outcome = await run()

    expect(outcome.state).toBe('ok')
    expect(outcome.failed).toBe(0)
    expect(emailRow(database)?.['sync_status']).toBe('complete')
    expect(String(emailRow(database)?.['html_body'])).toBe('<img src="cid:logo@example.test">')
  })
})
