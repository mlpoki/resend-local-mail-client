import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from './temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createAttachmentRepository } from '../../src/main/db/attachments.repo'
import type { InboundDetail } from '../../src/main/resend/provider'

/**
 * B-06's persistence half: the `attachments` table is the state machine.
 *
 * Three things are load-bearing and easy to get wrong:
 *
 *  1. **`pending/done/failed/skipped` is the ticket's four-state answer**, and `skipped`
 *     is B-05's to write. This repository must never move a row into it — a download
 *     that declines to run is `pending`, not `skipped`.
 *  2. **A `done` row keeps its `local_path`.** That path is the only record of where the
 *     file went; losing it orphans the bytes on disk.
 *  3. **A failed download is retryable**, so `markFailed` must leave the row findable and
 *     must not erase `local_path` from an earlier successful download (a re-download that
 *     failed cannot invalidate a file that is already there).
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-08T12:00:00.000Z')

function detail(overrides: Partial<InboundDetail> = {}): InboundDetail {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    cc: [],
    bcc: [],
    subject: 'With an attachment',
    createdAt: '2026-11-08T11:00:00.000Z',
    attachmentCount: 2,
    html: null,
    text: 'body',
    headers: null,
    receivedFor: ['a@inbox.example.test'],
    attachments: [
      {
        id: 'ra-1',
        filename: 'invoice.pdf',
        size: 128,
        contentType: 'application/pdf',
        contentId: null,
        disposition: 'attachment',
      },
      {
        id: 'ra-2',
        filename: null,
        size: 64,
        contentType: 'image/png',
        contentId: 'logo@example.test',
        disposition: 'inline',
      },
    ],
    rawDownload: null,
    ...overrides,
  }
}

function harness() {
  const database = freshDatabase('mail-attach-repo-')
  let counter = 0
  const mail = createMailRepository({
    database,
    now: NOW,
    newId: () => {
      counter += 1
      return `local-${String(counter)}`
    },
  })
  const attachments = createAttachmentRepository({ database })
  return { database, mail, attachments }
}

describe('attachment repository', () => {
  it('lists every attachment of a mail in all four states', () => {
    // The ticket's last checkbox: "`pending/done/failed/skipped` 四态可查".
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())

    const rows = attachments.listForEmail(saved.id)
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.downloadStatus)).toEqual(['pending', 'pending'])
    // A fresh row carries the real type and size, which is what the detail view shows
    // instead of the sender's claim about an extension.
    expect(rows[0]).toMatchObject({
      resendAttachmentId: 'ra-1',
      filename: 'invoice.pdf',
      contentType: 'application/pdf',
      size: 128,
      localPath: null,
      errorMessage: null,
    })
  })

  it('finds one attachment with its mail, so a download knows both ids', () => {
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())

    const row = attachments.findById(rows(attachments, saved.id)[0]!.id)
    expect(row).toMatchObject({
      emailId: saved.id,
      // The provider addresses an attachment by (emailId, attachmentId); the local row
      // only knows the local email id, so the resend id has to come with it.
      resendEmailId: 're-1',
      resendAttachmentId: 'ra-1',
    })
  })

  it('answers null for an id that is not there', () => {
    const { attachments } = harness()
    expect(attachments.findById('nope')).toBeNull()
  })

  it('records a completed download with its path', () => {
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[0]!.id

    attachments.markDone({ id, localPath: '/data/attachments/email-1/a-invoice.pdf' })

    const row = attachments.findById(id)
    expect(row?.downloadStatus).toBe('done')
    expect(row?.localPath).toBe('/data/attachments/email-1/a-invoice.pdf')
    // A stale reason from an earlier failure must not survive a success.
    expect(row?.errorMessage).toBeNull()
  })

  it('records a retryable failure and keeps the row findable', () => {
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[0]!.id

    attachments.markFailed({ id, message: '附件下载失败（HTTP 403）。' })

    const row = attachments.findById(id)
    expect(row?.downloadStatus).toBe('failed')
    expect(row?.errorMessage).toBe('附件下载失败（HTTP 403）。')
    // `failed` is the retry state, so no path is invented.
    expect(row?.localPath).toBeNull()
  })

  it('keeps an existing path when a later download fails', () => {
    // A re-download that fails must not make the archive forget a file the user can
    // still reveal: the old bytes are still on disk and still correct.
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[0]!.id

    attachments.markDone({ id, localPath: '/data/attachments/email-1/a-invoice.pdf' })
    attachments.markFailed({ id, message: '网络中断' })

    const row = attachments.findById(id)
    expect(row?.downloadStatus).toBe('failed')
    expect(row?.localPath).toBe('/data/attachments/email-1/a-invoice.pdf')
  })

  it('reports whether the row it tried to mark actually existed', () => {
    // The boolean exists so a caller can tell "recorded" from "the row vanished while the
    // download ran" — a mail emptied into the trash during a slow fetch deletes its
    // attachment rows by cascade. Returning `void` would make that indistinguishable from a
    // successful write, and the caller would log a failure against a row nobody can see.
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[0]!.id

    expect(attachments.markFailed({ id, message: '第一次失败' })).toBe(true)
    expect(attachments.markFailed({ id: 'gone', message: '不存在的行' })).toBe(false)
  })

  it('never moves a row into skipped', () => {
    // `skipped` describes an inline image B-05 declined to inline. This repository has
    // no method that writes it, which is the point: a download that is not started is
    // `pending`, and one that failed is `failed`.
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[1]!.id

    attachments.markFailed({ id, message: 'x' })
    expect(attachments.findById(id)?.downloadStatus).toBe('failed')

    attachments.markDone({ id, localPath: '/p' })
    expect(attachments.findById(id)?.downloadStatus).toBe('done')
  })

  it('leaves a B-05 skip marker alone when a download succeeds elsewhere', () => {
    // B-05 writes `skipped` with a reason (`too-large` / `failed`) for inline images it
    // declined. A sibling attachment's download must not disturb it.
    const { database, mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    database
      .prepare(
        `UPDATE attachments SET download_status = 'skipped', error_message = 'too-large'
          WHERE email_id = ? AND resend_attachment_id = 'ra-2'`,
      )
      .run(saved.id)

    const first = rows(attachments, saved.id)[0]!
    attachments.markDone({ id: first.id, localPath: '/p/a-invoice.pdf' })

    const second = rows(attachments, saved.id)[1]!
    expect(attachments.findById(second.id)).toMatchObject({
      downloadStatus: 'skipped',
      errorMessage: 'too-large',
    })
  })

  it('reports the paths already taken in one mail', () => {
    // What the path builder needs to avoid overwriting. Only `done` rows have a path.
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const [first, second] = rows(attachments, saved.id)

    attachments.markDone({ id: first!.id, localPath: '/p/email-1/a-invoice.pdf' })
    attachments.markFailed({ id: second!.id, message: 'x' })

    expect(attachments.pathsForEmail(saved.id)).toEqual(['/p/email-1/a-invoice.pdf'])
  })

  it('keeps an archived mail complete while its attachments stay pending', () => {
    // The ticket's fourth checkbox: "附件失败不阻塞邮件入库；`pending/done/failed/skipped`
    // 四态可查". The archive row's `sync_status` is B-02's, and nothing about an attachment
    // may reach it — otherwise a mail whose file is slow would look unread.
    const { database, mail, attachments } = harness()
    const saved = mail.saveInbound(detail())

    const syncStatus = database
      .prepare('SELECT sync_status FROM received_emails WHERE id = ?')
      .get(saved.id) as { sync_status: string }
    expect(syncStatus.sync_status).toBe('complete')
    expect(rows(attachments, saved.id).map((row) => row.downloadStatus)).toEqual([
      'pending',
      'pending',
    ])
  })

  it('survives a re-sync without resetting a downloaded file', () => {
    // `mail.repo`'s insert is `DO NOTHING` on conflict, which is what keeps B-06's
    // `done` + `local_path` across the daily full scan. A naive upsert would orphan the
    // file and make the user download it again every day.
    const { mail, attachments } = harness()
    const saved = mail.saveInbound(detail())
    const id = rows(attachments, saved.id)[0]!.id
    attachments.markDone({ id, localPath: '/p/email-1/a-invoice.pdf' })

    mail.saveInbound(detail())

    expect(attachments.findById(id)).toMatchObject({
      downloadStatus: 'done',
      localPath: '/p/email-1/a-invoice.pdf',
    })
  })
})

/** `listForEmail` is ordered by insertion, so index 0 is `ra-1`. */
function rows(
  repository: ReturnType<typeof createAttachmentRepository>,
  emailId: string,
): ReturnType<typeof repository.listForEmail> {
  return repository.listForEmail(emailId)
}
