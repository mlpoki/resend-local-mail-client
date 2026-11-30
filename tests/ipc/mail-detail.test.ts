import { describe, expect, it, afterEach } from 'vitest'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { createMailDetailHandlers } from '../../src/main/ipc/mail-detail'
import { getMailDetail } from '../../src/main/db/mail-detail.query'
import { buildRawHeaders, redactHeaders } from '../../src/main/core/headers'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'
import type { MailDetail } from '../../src/shared/schemas/mail-detail'
import type { Logger } from '../../src/main/log'

/**
 * `mail.get` (B-11) — the read side of the detail page.
 *
 * Three things are worth pinning here, and each is a way the page would otherwise lie:
 *
 *  1. **The §5 shape.** A detail is not a list row with more fields; the page reads names, so a
 *     missing `cc` or a `bodies` object instead of two columns would break silently.
 *  2. **A missing row is `RECEIVE_FAILED`, not `INVALID_ARGUMENT`.** §8 scopes that second code
 *     to a Zod refusal, and a stale list is a normal thing that happens (a poll removed the row
 *     while the user was clicking it).
 *  3. **Raw headers never carry anything that could be a credential.** §7.1 is an invariant, and
 *     the header panel is the one place attacker-adjacent strings reach the renderer.
 */
afterEach(cleanupDatabases)

const logger: Logger = {
  directory: '',
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
}

interface SeedOptions {
  html?: string | null
  text?: string | null
  headers?: Record<string, string> | null
  syncStatus?: 'complete' | 'partial' | 'failed'
  withRecipients?: boolean
  withAttachments?: boolean
}

const SEED_ID = 'mail-1'

function seed(database: MailDatabase, options: SeedOptions = {}): void {
  const stamp = '2026-11-16T12:00:00.000Z'
  database
    .prepare(
      `INSERT INTO received_emails
         (id, resend_email_id, thread_id, from_address, subject, text_body, html_body,
          search_text, headers_json, message_id, in_reply_to, received_at, sync_status, created_at)
       VALUES (?, 're-1', 'thread-1', 'Ada <ada@example.test>', 'Quarterly invoice', ?, ?,
               'body', ?, '<m1@example.test>', '<m0@example.test>', ?, ?, ?)`,
    )
    .run(
      SEED_ID,
      options.text === undefined ? 'plain body' : options.text,
      options.html === undefined ? '<p>html body</p>' : options.html,
      options.headers === undefined ? JSON.stringify({ 'message-id': '<m1@example.test>' }) : options.headers === null ? null : JSON.stringify(options.headers),
      stamp,
      options.syncStatus ?? 'complete',
      stamp,
    )

  if (options.withRecipients !== false) {
    const recipient = database.prepare(
      'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
    )
    recipient.run(SEED_ID, 'catch@inbox.test', 'to')
    recipient.run(SEED_ID, 'boss@example.test', 'cc')
  }

  if (options.withAttachments !== false) {
    const attachment = database.prepare(
      `INSERT INTO attachments
         (id, email_id, resend_attachment_id, filename, content_type, size,
          local_path, download_status, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    attachment.run('att-1', SEED_ID, 'ra-1', 'invoice.pdf', 'application/pdf', 101_043, null, 'pending', null, stamp)
    attachment.run('att-2', SEED_ID, 'ra-2', 'evil.exe', 'application/octet-stream', 2_048, 'C:/x/evil.exe', 'done', null, stamp)
    attachment.run('att-3', SEED_ID, 'ra-3', 'big.png', 'image/png', 9_000_000, null, 'skipped', 'too-large', stamp)
  }
}

function detail(database: MailDatabase): MailDetail {
  return getMailDetail(database, { id: SEED_ID })
}

describe('mail.get shape', () => {
  it('answers everything the detail page reads', () => {
    const database = freshDatabase('detail-shape-')
    seed(database)

    const result = detail(database)

    expect(result).toMatchObject({
      id: SEED_ID,
      threadId: 'thread-1',
      from: 'Ada <ada@example.test>',
      subject: 'Quarterly invoice',
      receivedAt: '2026-11-16T12:00:00.000Z',
      textBody: 'plain body',
      htmlBody: '<p>html body</p>',
      messageId: '<m1@example.test>',
      inReplyTo: '<m0@example.test>',
      syncStatus: 'complete',
    })
  })

  it('separates to, cc and bcc by kind', () => {
    const database = freshDatabase('detail-recipients-')
    seed(database)
    database
      .prepare('INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)')
      .run(SEED_ID, 'blind@example.test', 'bcc')

    const result = detail(database)

    expect(result.to).toEqual(['catch@inbox.test'])
    expect(result.cc).toEqual(['boss@example.test'])
    expect(result.bcc).toEqual(['blind@example.test'])
  })

  it('answers empty recipient lists rather than throwing for a failed placeholder', () => {
    // A `failed` row is written from a summary and may have no recipients at all. A page that
    // threw here could not show the "content not synced, retry" state §8 asks for.
    const database = freshDatabase('detail-no-recipients-')
    seed(database, { withRecipients: false, html: null, text: null, syncStatus: 'failed' })

    const result = detail(database)

    expect(result.to).toEqual([])
    expect(result.cc).toEqual([])
    expect(result.bcc).toEqual([])
    expect(result.syncStatus).toBe('failed')
    expect(result.htmlBody).toBeNull()
  })

  it('lists attachments with the sender-declared name, type, size and status', () => {
    const database = freshDatabase('detail-attachments-')
    seed(database)

    const result = detail(database)

    expect(result.attachments).toEqual([
      // `size` is bytes as declared; `localPath` is deliberately absent from the contract —
      // the renderer has no business knowing a filesystem path, only an attachment id.
      { id: 'att-1', filename: 'invoice.pdf', contentType: 'application/pdf', size: 101_043, downloadStatus: 'pending', errorMessage: null },
      { id: 'att-2', filename: 'evil.exe', contentType: 'application/octet-stream', size: 2_048, downloadStatus: 'done', errorMessage: null },
      { id: 'att-3', filename: 'big.png', contentType: 'image/png', size: 9_000_000, downloadStatus: 'skipped', errorMessage: 'too-large' },
    ])
    // The seeded `done` row has `local_path = 'C:/x/evil.exe'`; the contract must not carry it.
    // Asserted against the real serialised answer, so a future field named `localPath` fails here
    // rather than shipping a filesystem path to the renderer.
    expect(JSON.stringify(result)).not.toContain('C:/x')
  })

  it('answers an empty attachment list rather than null', () => {
    const database = freshDatabase('detail-no-attachments-')
    seed(database, { withAttachments: false })

    expect(detail(database).attachments).toEqual([])
  })

  it('keeps an empty-string filename as-is rather than inventing a name', () => {
    // `mail.repo` stores `''` when the sender gave none. Naming it "attachment" here would be a
    // claim about a file the app has never seen.
    const database = freshDatabase('detail-unnamed-')
    seed(database, { withAttachments: false })
    database
      .prepare(
        `INSERT INTO attachments (id, email_id, resend_attachment_id, filename, content_type, size,
                                  download_status, created_at)
         VALUES ('att-x', ?, 'ra-x', '', NULL, NULL, 'pending', '2026-11-16T12:00:00.000Z')`,
      )
      .run(SEED_ID)

    const attachment = detail(database).attachments[0]

    expect(attachment?.filename).toBe('')
    expect(attachment?.contentType).toBeNull()
    expect(attachment?.size).toBeNull()
  })

  it('rejects an unknown id with RECEIVE_FAILED, because the caller was not wrong', () => {
    const database = freshDatabase('detail-missing-')

    expect(() => getMailDetail(database, { id: 'nope' })).toThrowError(
      expect.objectContaining({ code: 'RECEIVE_FAILED' }),
    )
  })

  it('rejects an unknown sync_status by reading it as partial', () => {
    // The CHECK constraint makes this unreachable through the app; a hand-edited database should
    // not crash the detail page, and `partial` is the honest reading ("we cannot promise whole").
    const database = freshDatabase('detail-status-')
    seed(database)
    database.pragma('ignore_check_constraints = ON')
    database.prepare("UPDATE received_emails SET sync_status = 'weird' WHERE id = ?").run(SEED_ID)
    database.pragma('ignore_check_constraints = OFF')

    expect(detail(database).syncStatus).toBe('partial')
  })
})

describe('the raw header panel', () => {
  it('lists the stored headers in a stable order, lower-cased', () => {
    const database = freshDatabase('detail-headers-')
    seed(database, {
      headers: { 'message-id': '<m1@example.test>', from: 'Ada <ada@example.test>', subject: 'Quarterly invoice' },
    })

    const result = detail(database)

    expect(result.headers).toEqual([
      { name: 'from', value: 'Ada <ada@example.test>' },
      { name: 'message-id', value: '<m1@example.test>' },
      { name: 'subject', value: 'Quarterly invoice' },
    ])
  })

  it('answers an empty list when the mail carries no headers, as a failed placeholder does', () => {
    const database = freshDatabase('detail-headers-none-')
    seed(database, { headers: null })

    expect(detail(database).headers).toEqual([])
  })

  it('drops anything that could carry a credential or a signature', () => {
    // §7.1 is an invariant, not a preference: a Key must not reach the renderer. Headers are the
    // one place an attacker-adjacent string does, so the filter is here rather than in the view.
    const database = freshDatabase('detail-headers-secret-')
    seed(database, {
      headers: {
        'message-id': '<m1@example.test>',
        authorization: 'Bearer re_SECRET_VALUE',
        'x-api-key': 're_SECRET_VALUE',
        'x-auth-token': 're_SECRET_VALUE',
        'x-envelope-from': 'bounce@example.test',
        'dkim-signature': 'v=1; bh=SECRET',
        'arc-seal': 'i=1; b=SECRET',
        'authentication-results': 'dkim=pass header.d=example.test',
        cookie: 'session=SECRET',
      } as Record<string, string>,
    })

    const names = detail(database).headers.map((header) => header.name)

    expect(names).toEqual(['message-id'])
    expect(JSON.stringify(detail(database))).not.toContain('SECRET')
  })
})

describe('the header helpers on their own', () => {
  it('normalises a mixed-case key set without dropping anything safe', () => {
    // V-003 measured all-lowercase keys, but the type is `Record<string,string>` and nothing in
    // the API contract promises that forever.
    expect(buildRawHeaders({ 'Message-ID': '<a>', FROM: 'x@y.test' })).toEqual([
      { name: 'from', value: 'x@y.test' },
      { name: 'message-id', value: '<a>' },
    ])
  })

  it('drops a blank header rather than rendering an empty row', () => {
    expect(buildRawHeaders({ subject: '  ', from: 'a@b.test' })).toEqual([
      { name: 'from', value: 'a@b.test' },
    ])
  })

  it('answers nothing for null headers', () => {
    expect(buildRawHeaders(null)).toEqual([])
  })

  it('keeps the redaction list in one place, matching by lower-cased name', () => {
    expect(Object.keys(redactHeaders({ AUTHORIZATION: 'x', to: 'a@b.test' }))).toEqual(['to'])
  })
})

describe('mail.get through the router', () => {
  function routerFor(database: MailDatabase) {
    // No `audit` / `logger`: the handler takes only the archive now. Passing an unused writer was
    // the kind of "wired for later" dependency that makes a module's contract describe a different
    // module; the "does not audit a read" test below proves the absence is deliberate.
    return createIpcRouter(createMailDetailHandlers({ database }), logger)
  }

  it('answers Ok with the detail', async () => {
    const database = freshDatabase('detail-ipc-')
    seed(database)

    const result = await routerFor(database)('mail.get', { id: SEED_ID })

    expect(result.ok).toBe(true)
    if (result.ok) expect((result.data as MailDetail).id).toBe(SEED_ID)
  })

  it('refuses a malformed payload with INVALID_ARGUMENT', async () => {
    const database = freshDatabase('detail-ipc-bad-')

    for (const payload of [{}, { id: 42 }, { id: '' }, { id: 'a', extra: 1 }]) {
      const result = await routerFor(database)('mail.get', payload)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
    }
  })

  it('carries the missing-row code through the envelope', async () => {
    const database = freshDatabase('detail-ipc-missing-')

    const result = await routerFor(database)('mail.get', { id: 'nope' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('RECEIVE_FAILED')
  })

  it('does not audit a read', async () => {
    // §7.9 is about writes. An audit row per detail open would grow without bound and would say
    // nothing an operator could act on.
    const database = freshDatabase('detail-ipc-audit-')
    seed(database)

    await routerFor(database)('mail.get', { id: SEED_ID })

    expect(database.prepare('SELECT COUNT(*) AS n FROM audit_logs').get()).toEqual({ n: 0 })
  })
})
