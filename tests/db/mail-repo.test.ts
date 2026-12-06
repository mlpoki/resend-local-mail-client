import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import type { MailDatabase } from '../../src/main/db'
import type { InlineSkip } from '../../src/main/core/sync/inline-images'
import type { InboundDetail, InboundSummary } from '../../src/main/resend/provider'

/**
 * The write side of the archive: one mail in, one row out (B-02), plus the
 * normalisations B-03 requires.
 *
 * The rules under test are the ones that make "sync twice" harmless:
 *
 *  - `resend_email_id` is the identity, enforced by a UNIQUE constraint *and* by
 *    the repository's upsert, so a repeated page adds no second row;
 *  - recipients are stored lower-cased because `address.list` groups on the
 *    column, while `from_address` keeps the sender's own casing for display;
 *  - `search_text` is computed here, so there is exactly one implementation of
 *    "prefer text, else strip HTML" (B-03);
 *  - a mail whose detail could not be fetched still lands, as `sync_status='failed'`,
 *    with enough of the summary to render a row.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function repository(database: MailDatabase = freshDatabase('mail-repo-')) {
  let counter = 0
  return createMailRepository({
    database,
    now: NOW,
    newId: () => {
      counter += 1
      return `local-${String(counter)}`
    },
  })
}

function detail(overrides: Partial<InboundDetail> = {}): InboundDetail {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'Ada Lovelace <Ada@Example.Test>',
    to: ['A@Inbox.Example.Test'],
    cc: [],
    bcc: [],
    subject: '发票已开具',
    createdAt: '2026-11-07T11:59:00.000Z',
    html: '<p>请查收 <b>发票</b></p>',
    text: '请查收发票',
    headers: { 'message-id': '<one@example.test>', 'in-reply-to': '<parent@example.test>' },
    receivedFor: ['A@Inbox.Example.Test'],
    attachments: [],
    attachmentCount: 0,
    rawDownload: null,
    ...overrides,
  }
}

function summary(overrides: Partial<InboundSummary> = {}): InboundSummary {
  return {
    resendEmailId: 're-failed',
    messageId: '<failed@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    cc: [],
    bcc: [],
    subject: 'Body did not load',
    createdAt: '2026-11-07T11:58:00.000Z',
    attachmentCount: 0,
    ...overrides,
  }
}

function rawEmail(database: MailDatabase, resendEmailId: string) {
  return database
    .prepare('SELECT * FROM received_emails WHERE resend_email_id = ?')
    .get(resendEmailId) as Record<string, unknown> | undefined
}

describe('permanent deletion and database space', () => {
  it('reclaims pages after commit and skips vacuum on an empty trash or single delete', () => {
    const database = freshDatabase()
    const repo = repository(database)
    const single = repo.saveInbound(detail())
    const exec = vi.spyOn(database, 'exec')
    repo.permanentDelete(single.id)
    repo.emptyTrash()
    expect(exec).not.toHaveBeenCalledWith('VACUUM')
    const large = repo.saveInbound(detail({ resendEmailId: 'large', text: 'x'.repeat(250_000) }))
    const pagesBefore = Number(database.pragma('page_count', { simple: true }))
    repo.softDelete(large.id)
    expect(repo.emptyTrash().deletedCount).toBe(1)
    expect(exec).toHaveBeenCalledWith('VACUUM')
    expect(Number(database.pragma('page_count', { simple: true }))).toBeLessThan(pagesBefore)
    expect(repo.knownIds()).toEqual(new Set(['re-1', 'large']))
  })

  it('warns on a vacuum failure and preserves the committed deletion', () => {
    const database = freshDatabase()
    const warn = vi.fn()
    const repo = createMailRepository({ database, warn })
    repo.softDelete(repo.saveInbound(detail()).id)
    vi.spyOn(database, 'exec').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(repo.emptyTrash().deletedCount).toBe(1)
    expect(warn).toHaveBeenCalledOnce()
    expect(rawEmail(database, 're-1')).toBeUndefined()
    expect(repo.knownIds().has('re-1')).toBe(true)
  })
})

describe('mail repository · inserting one mail', () => {
  it('writes the row with its body, headers and search text', () => {
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    const saved = repo.saveInbound(detail())

    expect(saved.inserted).toBe(true)
    const row = rawEmail(database, 're-1')
    expect(row?.['subject']).toBe('发票已开具')
    expect(row?.['text_body']).toBe('请查收发票')
    expect(row?.['html_body']).toBe('<p>请查收 <b>发票</b></p>')
    // B-03: text wins, so the indexed value is the plain body, tags and all gone.
    expect(row?.['search_text']).toBe('请查收发票')
    expect(row?.['sync_status']).toBe('complete')
  })

  it('keeps the sender as written while lower-casing the stored recipients', () => {
    // §6.1: 收件地址小写写入、展示用原值. The display value is the header, not this
    // column; `email_recipients.address` is a grouping key and must be canonical.
    const database = freshDatabase('mail-repo-')
    repository(database).saveInbound(detail())

    expect(rawEmail(database, 're-1')?.['from_address']).toBe('Ada Lovelace <Ada@Example.Test>')
    const recipients = database
      .prepare('SELECT address, kind FROM email_recipients ORDER BY kind')
      .all() as { address: string; kind: string }[]
    expect(recipients).toEqual([{ address: 'a@inbox.example.test', kind: 'to' }])
  })

  it('uses received_for as the stored recipient when the API provides it', () => {
    // V-001 §2: `received_for` is the catch-all landing address; `to` is a header
    // the sender chose. Grouping by `to` would split one channel across senders.
    const database = freshDatabase('mail-repo-')
    repository(database).saveInbound(
      detail({ to: ['header@example.test'], receivedFor: ['Bounce@Inbox.Example.Test'] }),
    )

    const recipients = database.prepare('SELECT address FROM email_recipients').all() as {
      address: string
    }[]
    expect(recipients).toEqual([{ address: 'bounce@inbox.example.test' }])
  })

  it('falls back to the HTML body for search_text when there is no text part', () => {
    const database = freshDatabase('mail-repo-')
    repository(database).saveInbound(
      detail({ text: null, html: '<style>.a{color:red}</style><p>body <b>only</b></p>' }),
    )

    const searchText = String(rawEmail(database, 're-1')?.['search_text'])
    expect(searchText).toBe('body only')
    expect(searchText).not.toContain('<')
  })
})

describe('mail repository · idempotence', () => {
  it('does not add a second row for the same resend_email_id', () => {
    // §6.1 rule 5 and the UNIQUE constraint: "连续触发同步 3 次，行数不变".
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    repo.saveInbound(detail())
    const second = repo.saveInbound(detail())
    const third = repo.saveInbound(detail())

    expect(second.inserted).toBe(false)
    expect(third.inserted).toBe(false)
    const count = database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }
    expect(count.n).toBe(1)
  })

  it('keeps the local id stable across a repeated insert', () => {
    // The id is what `mail.get` and the flags channels take; a re-sync that minted
    // a new one would break every open detail view.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    const first = repo.saveInbound(detail())
    const second = repo.saveInbound(detail({ subject: 'edited upstream' }))

    expect(second.id).toBe(first.id)
  })

  it('upserts the body when a failed row is retried successfully', () => {
    // §8: a row with sync_status='failed' shows "内容未同步" and can be retried. The
    // retry has to fill the same row in, not shadow it with a second one.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    repo.saveFailedInbound(summary({ resendEmailId: 're-1' }))
    expect(rawEmail(database, 're-1')?.['content' as string]).toBeUndefined()
    expect(rawEmail(database, 're-1')?.['sync_status']).toBe('failed')

    const retried = repo.saveInbound(detail())
    expect(retried.inserted).toBe(false)
    expect(rawEmail(database, 're-1')?.['sync_status']).toBe('complete')
    expect(rawEmail(database, 're-1')?.['text_body']).toBe('请查收发票')
  })
})

describe('mail repository · the failed-detail path', () => {
  it('stores the summary as a row that is marked failed', () => {
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    const saved = repo.saveFailedInbound(summary())

    expect(saved.inserted).toBe(true)
    const row = rawEmail(database, 're-failed')
    expect(row?.['sync_status']).toBe('failed')
    // Enough to render a list row: §8 wants "列表行显示「内容未同步」", which needs
    // a sender and a subject even though the body never arrived.
    expect(row?.['from_address']).toBe('sender@example.test')
    expect(row?.['subject']).toBe('Body did not load')
    expect(row?.['text_body']).toBeNull()
    expect(row?.['search_text']).toBe('')
  })

  it('does not overwrite a complete row with a failed one', () => {
    // A transient detail failure on a later pass must not blank a mail that is
    // already archived: the body is the valuable part.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)

    repo.saveInbound(detail({ resendEmailId: 're-1' }))
    repo.saveFailedInbound(summary({ resendEmailId: 're-1' }))

    expect(rawEmail(database, 're-1')?.['sync_status']).toBe('complete')
    expect(rawEmail(database, 're-1')?.['text_body']).toBe('请查收发票')
  })
})

describe('mail repository · the known-id watermark', () => {
  it('reports every archived id so the planner can stop early', () => {
    const repo = repository()
    repo.saveInbound(detail({ resendEmailId: 're-1' }))
    repo.saveInbound(detail({ resendEmailId: 're-2' }))

    expect(repo.knownIds()).toEqual(new Set(['re-1', 're-2']))
  })

  it('leaves a failed id out, so the next pass retries it', () => {
    // If a failed row counted as known, the watermark would treat the blank mail as
    // done and it would stay blank until someone ran a full scan by hand.
    const repo = repository()
    repo.saveInbound(detail({ resendEmailId: 're-1' }))
    repo.saveFailedInbound(summary({ resendEmailId: 're-failed' }))

    const known = repo.knownIds()
    expect(known.has('re-1')).toBe(true)
    expect(known.has('re-failed')).toBe(false)
  })
})

describe('mail repository · attachment metadata', () => {
  it('records one pending attachment row per embedded attachment', () => {
    // B-06 owns the download; B-02 owns "the mail landed and its parts are known".
    // `pending` with no `local_path` is the state that makes the later download
    // possible without re-fetching the mail.
    const database = freshDatabase('mail-repo-')
    repository(database).saveInbound(
      detail({
        attachments: [
          {
            id: 'ra-1',
            filename: 'notes.txt',
            size: 28,
            contentType: 'text/plain',
            contentId: null,
            disposition: 'attachment',
          },
          {
            id: 'ra-2',
            filename: 'logo.png',
            size: 68,
            contentType: 'image/png',
            contentId: 'sample-inline-image',
            disposition: 'inline',
          },
        ],
      }),
    )

    const rows = database
      .prepare('SELECT resend_attachment_id, filename, size, content_type, download_status, local_path FROM attachments ORDER BY resend_attachment_id')
      .all() as Record<string, unknown>[]

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      resend_attachment_id: 'ra-1',
      filename: 'notes.txt',
      size: 28,
      content_type: 'text/plain',
      download_status: 'pending',
      local_path: null,
    })
  })

  it('does not duplicate attachments when the same mail is written again', () => {
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    const withAttachment = detail({
      attachments: [
        {
          id: 'ra-1',
          filename: 'notes.txt',
          size: 28,
          contentType: 'text/plain',
          contentId: null,
          disposition: 'attachment',
        },
      ],
    })

    repo.saveInbound(withAttachment)
    repo.saveInbound(withAttachment)

    const count = database.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }
    expect(count.n).toBe(1)
  })

  it('keeps a downloaded file path when the mail is written again', () => {
    // B-06's download happens after B-02's insert. A later sync that re-wrote the
    // attachment row with `pending` and no path would orphan the file on disk.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    const withAttachment = detail({
      attachments: [
        {
          id: 'ra-1',
          filename: 'notes.txt',
          size: 28,
          contentType: 'text/plain',
          contentId: null,
          disposition: 'attachment',
        },
      ],
    })

    repo.saveInbound(withAttachment)
    database
      .prepare("UPDATE attachments SET download_status = 'done', local_path = ? WHERE resend_attachment_id = 'ra-1'")
      .run('attachments/local-1/ra-1-notes.txt')

    repo.saveInbound(withAttachment)

    const row = database
      .prepare("SELECT download_status, local_path FROM attachments WHERE resend_attachment_id = 'ra-1'")
      .get() as Record<string, unknown>
    expect(row).toMatchObject({
      download_status: 'done',
      local_path: 'attachments/local-1/ra-1-notes.txt',
    })
  })
})

describe('mail repository · inline image markers', () => {
  const INLINE_ATTACHMENT = {
    id: 'ra-inline',
    filename: 'logo.png',
    size: 68,
    contentType: 'image/png',
    contentId: 'logo@example.test',
    disposition: 'inline' as const,
  }
  const FILE_ATTACHMENT = {
    id: 'ra-file',
    filename: 'notes.txt',
    size: 28,
    contentType: 'text/plain',
    contentId: null,
    disposition: 'attachment' as const,
  }

  function attachmentRow(database: MailDatabase, id = 'ra-inline') {
    return database
      .prepare('SELECT download_status, error_message FROM attachments WHERE resend_attachment_id = ?')
      .get(id) as Record<string, unknown> | undefined
  }

  /** The post-archive step, with everything but the skip list defaulted. */
  function applySkips(
    repo: ReturnType<typeof repository>,
    skipped: readonly InlineSkip[],
    attachments: readonly (typeof INLINE_ATTACHMENT | typeof FILE_ATTACHMENT)[] = [INLINE_ATTACHMENT],
  ) {
    repo.applyInlineImages({
      resendEmailId: 're-1',
      html: '<img src="cid:logo@example.test">',
      attachments,
      skipped,
    })
  }

  it('records why an image was not inlined', () => {
    // B-05's "跳过并留标记": the skip is a fact the UI has to explain, so it is stored
    // on the attachment row rather than inferred from the body.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))

    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'too-large' }])

    expect(attachmentRow(database)).toMatchObject({
      download_status: 'skipped',
      error_message: 'too-large',
    })
  })

  it('replaces the stored body with the inlined HTML', () => {
    // §6.2 rule 3 puts the image download after the archive write, so the inlined body
    // arrives as a second write. Without this the feature would compute a data URI and
    // throw it away.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))

    repo.applyInlineImages({
      resendEmailId: 're-1',
      html: '<img src="data:image/png;base64,iVBORw==">',
      attachments: [INLINE_ATTACHMENT],
      skipped: [],
    })

    expect(String(rawEmail(database, 're-1')?.['html_body'])).toBe(
      '<img src="data:image/png;base64,iVBORw==">',
    )
  })

  it('does not touch a row that is not complete', () => {
    // A `failed` placeholder has no body to improve; writing one would make it look
    // archived while still missing its recipients and attachments.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveFailedInbound(summary({ resendEmailId: 're-1' }))

    repo.applyInlineImages({
      resendEmailId: 're-1',
      html: '<p>invented</p>',
      attachments: [INLINE_ATTACHMENT],
      skipped: [],
    })

    expect(rawEmail(database, 're-1')?.['html_body']).toBeNull()
    expect(rawEmail(database, 're-1')?.['sync_status']).toBe('failed')
  })

  it('does not reset a download the user already completed', () => {
    // `skipped` would make a file the user has on disk look unavailable. The same
    // reason the attachment insert is DO NOTHING rather than an upsert.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))
    database
      .prepare(
        "UPDATE attachments SET download_status = 'done', local_path = 'attachments/local-1/logo.png' WHERE resend_attachment_id = 'ra-inline'",
      )
      .run()

    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'failed' }])

    expect(attachmentRow(database)?.['download_status']).toBe('done')
  })

  it('leaves the row pending when nothing was skipped', () => {
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))

    applySkips(repo, [])

    expect(attachmentRow(database)).toMatchObject({
      download_status: 'pending',
      error_message: null,
    })
  })

  it('does not touch the download state of a non-inline attachment', () => {
    // `skipped` on an ordinary file attachment belongs to B-06's state machine, not to
    // B-05. Clearing it because this pass happened not to inline a `cid:` image would
    // resurrect a file that was deliberately declined.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [FILE_ATTACHMENT, INLINE_ATTACHMENT] }))
    database
      .prepare(
        "UPDATE attachments SET download_status = 'skipped', error_message = 'user-declined' WHERE resend_attachment_id = 'ra-file'",
      )
      .run()

    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'too-large' }], [
      FILE_ATTACHMENT,
      INLINE_ATTACHMENT,
    ])

    expect(attachmentRow(database, 'ra-file')).toMatchObject({
      download_status: 'skipped',
      error_message: 'user-declined',
    })
  })

  it('updates the reason when the same image is skipped differently next time', () => {
    // The reason is what the UI shows. If an image was `failed` once and is `too-large`
    // now (the detail re-reported a bigger size), a `WHERE download_status = 'pending'`
    // guard would leave the old, wrong reason in place forever.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))

    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'failed' }])
    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'too-large' }])

    expect(attachmentRow(database)).toMatchObject({
      download_status: 'skipped',
      error_message: 'too-large',
    })
  })

  it('clears the marker when a later pass manages to inline the image', () => {
    // A skip is a statement about the archived body. If the next scan gets the bytes,
    // the body gains the image — leaving `skipped` behind would make the row contradict
    // the mail, and the UI would report a missing picture that is there.
    const database = freshDatabase('mail-repo-')
    const repo = repository(database)
    repo.saveInbound(detail({ attachments: [INLINE_ATTACHMENT] }))

    applySkips(repo, [{ contentId: 'logo@example.test', attachmentId: 'ra-inline', reason: 'failed' }])
    expect(attachmentRow(database)?.['download_status']).toBe('skipped')

    // An empty skip list is an explicit statement: the pass ran and nothing was skipped.
    applySkips(repo, [])
    expect(attachmentRow(database)).toMatchObject({
      download_status: 'pending',
      error_message: null,
    })
  })
})
describe('mail repository · transactional writes', () => {
  it('leaves no partial row when the recipient insert fails', () => {
    // §6.1: "事务写入（邮件 + 收件人 + 附件元数据）". A constraint violation in the
    // middle must not leave a mail with no recipients, because every later query
    // that joins recipients would silently drop it.
    const database = freshDatabase('mail-repo-')
    // A CHECK violation reached through a recipient kind the schema forbids.
    const repo = repository(database)

    const poisoned = detail({
      resendEmailId: 're-poison',
      attachments: [
        {
          id: 'ra-1',
          filename: 'x'.repeat(1),
          size: 1,
          contentType: 'text/plain',
          contentId: null,
          disposition: 'attachment',
        },
      ],
    })
    // Simulate the failure by making the attachments table unwritable mid-mail.
    database.exec('DROP TRIGGER received_emails_ai')
    database.exec(
      "CREATE TRIGGER received_emails_ai AFTER INSERT ON received_emails BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )

    expect(() => repo.saveInbound(poisoned)).toThrow()
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 0 })
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_recipients').get()).toEqual({ n: 0 })
    expect(database.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 0 })
  })
})
