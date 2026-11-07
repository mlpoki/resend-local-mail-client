import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase, type MailDatabase } from '../../src/main/db'

const temporaryDirectories: string[] = []
const opened: MailDatabase[] = []

function freshDatabase(): MailDatabase {
  const directory = mkdtempSync(join(tmpdir(), 'mail-schema-'))
  temporaryDirectories.push(directory)
  const database = openDatabase({ path: join(directory, 'mail.db') })
  opened.push(database)
  return database
}

afterEach(() => {
  while (opened.length > 0) {
    const database = opened.pop()
    if (database !== undefined) closeDatabase(database)
  }
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
})

function now(): string {
  return new Date('2026-11-07T12:00:00.000Z').toISOString()
}

function insertEmail(database: MailDatabase, values: { id: string; subject: string; searchText: string }): void {
  database
    .prepare(
      `INSERT INTO received_emails
         (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      values.id,
      `resend-${values.id}`,
      `thread-${values.id}`,
      'sender@example.test',
      values.subject,
      values.searchText,
      now(),
      now(),
    )
}

/**
 * Runs a search the way the app will: match through FTS, then join back to the
 * email. Selecting `subject` straight from `email_fts` would prove nothing —
 * an external-content table reads column values from `received_emails`, so it
 * echoes the live row whether or not the index is in step. Row identity is what
 * the index actually decides.
 */
function ftsMatches(database: MailDatabase, term: string): string[] {
  const rows = database
    .prepare(
      `SELECT r.id AS id
         FROM email_fts f
         JOIN received_emails r ON r.rowid = f.rowid
        WHERE email_fts MATCH ?`,
    )
    .all(`"${term}"`) as { id: string }[]
  return rows.map((row) => row.id).sort()
}

describe('baseline schema', () => {
  it('has every table from v1-scope §4', () => {
    const database = freshDatabase()
    // FTS5 materialises its own `email_fts_*` shadow tables; they are SQLite
    // internals, not part of the schema under test.
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'email\\_fts\\_%' ESCAPE '\\' ORDER BY name",
      )
      .all() as { name: string }[]

    expect(tables.map((table) => table.name)).toEqual([
      'attachments',
      'audit_logs',
      'domains',
      'email_fts',
      'email_recipients',
      'outbound_emails',
      'outbound_recipients',
      'received_emails',
      'schema_meta',
      'sender_identities',
      'settings',
      'sync_state',
    ])
  })

  it('keeps the §4 column names and order for every table', () => {
    const database = freshDatabase()
    const expected: Record<string, string[]> = {
      schema_meta: ['key', 'value'],
      settings: ['key', 'value'],
      domains: [
        'id',
        'resend_domain_id',
        'domain_name',
        'purpose',
        'can_send',
        'can_receive',
        'status',
        'dns_snapshot',
        'last_checked_at',
        'created_at',
        'updated_at',
      ],
      sender_identities: [
        'id',
        'domain_id',
        'email_address',
        'display_name',
        'reply_to',
        'is_default',
        'created_at',
      ],
      received_emails: [
        'id',
        'resend_email_id',
        'thread_id',
        'from_address',
        'subject',
        'text_body',
        'html_body',
        'search_text',
        'headers_json',
        'message_id',
        'in_reply_to',
        'received_at',
        'is_read',
        'is_starred',
        'is_archived',
        'deleted_at',
        'sync_status',
        'created_at',
      ],
      email_recipients: ['email_id', 'address', 'kind'],
      attachments: [
        'id',
        'email_id',
        'resend_attachment_id',
        'filename',
        'content_type',
        'size',
        'local_path',
        'download_status',
        'error_message',
        'created_at',
      ],
      outbound_emails: [
        'id',
        'resend_email_id',
        'from_address',
        'from_display_name',
        'reply_to',
        'subject',
        'html_body',
        'text_body',
        'status',
        'idempotency_key',
        'error_code',
        'error_message',
        'in_reply_to',
        'references_json',
        'created_at',
        'accepted_at',
        'delivered_at',
        'deleted_at',
      ],
      outbound_recipients: ['outbound_id', 'address', 'kind'],
      sync_state: ['resource', 'last_seen_id', 'last_success_at', 'last_attempt_at', 'status', 'error_message'],
      audit_logs: ['id', 'action', 'actor', 'target', 'result', 'created_at'],
    }

    for (const [table, columns] of Object.entries(expected)) {
      const actual = (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (column) => column.name,
      )
      expect(actual, table).toEqual(columns)
    }
  })

  it('creates the §4 indexes and the FTS maintenance triggers', () => {
    const database = freshDatabase()
    const names = (
      database
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('index','trigger') ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name)

    expect(names).toEqual(expect.arrayContaining([
      'idx_received_at',
      'idx_received_thread',
      'idx_received_message_id',
      'idx_recipients_address',
      'idx_attachments_email',
      'idx_outbound_status',
    ]))
    expect(names).toEqual(
      expect.arrayContaining([
        'received_emails_ai',
        'received_emails_ad',
        'received_emails_au',
      ]),
    )
  })

  it('indexes subject and search_text into email_fts on insert, update and delete', () => {
    const database = freshDatabase()

    insertEmail(database, { id: 'a', subject: 'Invoice for March', searchText: 'please find the invoice attached' })
    expect(ftsMatches(database, 'Invoice')).toEqual(['a'])
    expect(ftsMatches(database, 'attached')).toEqual(['a'])
    expect(ftsMatches(database, 'receipt')).toEqual([])

    database
      .prepare('UPDATE received_emails SET subject = ?, search_text = ? WHERE id = ?')
      .run('Receipt for April', 'here is the receipt', 'a')
    expect(ftsMatches(database, 'receipt')).toEqual(['a'])
    expect(ftsMatches(database, 'Invoice')).toEqual([])
    expect(ftsMatches(database, 'attached')).toEqual([])

    database.prepare('DELETE FROM received_emails WHERE id = ?').run('a')
    expect(ftsMatches(database, 'receipt')).toEqual([])
  })

  // Negative control: the assertions above only mean something if a missing
  // trigger is actually visible to them.
  it('stops matching once a trigger is dropped', () => {
    const database = freshDatabase()
    insertEmail(database, { id: 'a', subject: 'Invoice for March', searchText: 'attached' })
    expect(ftsMatches(database, 'Invoice')).toEqual(['a'])

    database.exec('DROP TRIGGER received_emails_au')
    database.prepare('UPDATE received_emails SET subject = ? WHERE id = ?').run('Receipt for April', 'a')

    // With the mirror trigger gone the index keeps the stale token, which is
    // exactly the failure the positive test must catch.
    expect(ftsMatches(database, 'Invoice')).toEqual(['a'])
    expect(ftsMatches(database, 'Receipt')).toEqual([])
  })

  it('rejects invalid enum values and cascades recipients away with their email', () => {
    const database = freshDatabase()

    expect(() =>
      database
        .prepare(
          `INSERT INTO domains (id, resend_domain_id, domain_name, purpose, status, created_at, updated_at)
           VALUES ('d1', 'rd1', 'example.test', 'nonsense', 'verified', ?, ?)`,
        )
        .run(now(), now()),
    ).toThrow(/CHECK constraint failed/)

    database
      .prepare(
        `INSERT INTO domains (id, resend_domain_id, domain_name, purpose, status, created_at, updated_at)
         VALUES ('d1', 'rd1', 'example.test', 'both', 'verified', ?, ?)`,
      )
      .run(now(), now())
    insertEmail(database, { id: 'a', subject: 'Hello world', searchText: 'hello' })
    database
      .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES ('a', 'to@example.test', 'to')")
      .run()
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_recipients').get()).toEqual({ n: 1 })

    database.prepare('DELETE FROM received_emails WHERE id = ?').run('a')
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_recipients').get()).toEqual({ n: 0 })
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_fts').get()).toEqual({ n: 0 })
  })
})
