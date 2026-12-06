import { describe, expect, it } from 'vitest'
import type { MailDatabase } from '../../src/main/db'
import { deletedEmailTombstonesMigration } from '../../src/main/db/migrations/0003_deleted_email_tombstones'
import { freshDatabase } from './temporary-database'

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
 * Asks the FTS index itself which rows it holds.
 *
 * Deliberately does *not* join `received_emails` back in: `email_fts` is an
 * external-content table, so a join would drop a deleted email's row even when
 * the delete trigger never fired, and the assertion could never fail. Rowids are
 * returned instead, because for external-content tables the indexed column
 * values come from the content table rather than from the index.
 */
function ftsMatches(database: MailDatabase, term: string): number[] {
  const rows = database
    .prepare('SELECT rowid AS rowid FROM email_fts WHERE email_fts MATCH ?')
    .all(`"${term}"`) as { rowid: number }[]
  return rows.map((row) => row.rowid).sort()
}

/** Resolves an email id to the rowid the FTS index keys on. */
function rowidOf(database: MailDatabase, id: string): number {
  const row = database.prepare('SELECT rowid AS rowid FROM received_emails WHERE id = ?').get(id) as {
    rowid: number
  }
  return row.rowid
}

describe('baseline schema', () => {
  it('can reapply the tombstone migration without losing a deletion', () => {
    const database = freshDatabase()
    database.prepare('INSERT INTO deleted_email_tombstones VALUES (?, ?)').run('deleted', now())
    deletedEmailTombstonesMigration.up(database)
    expect(database.prepare('SELECT resend_email_id FROM deleted_email_tombstones').pluck().all()).toEqual(['deleted'])
  })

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
      'address_preferences',
      'attachments',
      'audit_logs',
      'deleted_email_tombstones',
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
      deleted_email_tombstones: ['resend_email_id', 'deleted_at'],
      address_preferences: ['address', 'pinned_at', 'is_hidden', 'updated_at'],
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

  it('creates exactly the §4 indexes and FTS maintenance triggers', () => {
    const database = freshDatabase()
    // `sqlite_autoindex_*` entries are the implicit result of PRIMARY KEY and
    // UNIQUE constraints; only explicit indexes are part of the §4 schema.
    const namesOf = (type: 'index' | 'trigger'): string[] =>
      (
        database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite\\_autoindex\\_%' ESCAPE '\\' ORDER BY name",
          )
          .all(type) as { name: string }[]
      ).map((row) => row.name)

    // Exact sets, not `arrayContaining`: an added or renamed index/trigger is a
    // schema deviation and must fail here.
    expect(namesOf('index')).toEqual([
      'idx_address_preferences_hidden',
      'idx_attachments_email',
      'idx_outbound_status',
      'idx_received_at',
      'idx_received_message_id',
      'idx_received_thread',
      'idx_recipients_address',
    ])
    expect(namesOf('trigger')).toEqual([
      'received_emails_ad',
      'received_emails_ai',
      'received_emails_au',
    ])
  })

  it('builds each index on exactly the §4 columns', () => {
    const database = freshDatabase()
    // A name-only check would miss a swapped column order or a missing DESC,
    // both of which change what the index actually speeds up.
    const columnsOf = (index: string): string[] =>
      (
        database.prepare(`PRAGMA index_xinfo('${index}')`).all() as {
          name: string | null
          desc: number
          key: number
        }[]
      )
        .filter((row) => row.key === 1 && row.name !== null)
        .map((row) => `${row.name as string}${row.desc === 1 ? ' DESC' : ''}`)

    expect(columnsOf('idx_received_at')).toEqual(['received_at DESC'])
    expect(columnsOf('idx_received_thread')).toEqual(['thread_id'])
    expect(columnsOf('idx_received_message_id')).toEqual(['message_id'])
    expect(columnsOf('idx_recipients_address')).toEqual(['address', 'email_id'])
    expect(columnsOf('idx_attachments_email')).toEqual(['email_id'])
    expect(columnsOf('idx_outbound_status')).toEqual(['status'])
  })

  it('indexes subject and search_text into email_fts on insert, update and delete', () => {
    const database = freshDatabase()

    insertEmail(database, { id: 'a', subject: 'Invoice for March', searchText: 'please find the invoice attached' })
    const rowid = rowidOf(database, 'a')
    expect(ftsMatches(database, 'Invoice')).toEqual([rowid])
    expect(ftsMatches(database, 'attached')).toEqual([rowid])
    // Trigram tokenizer: a 3-char substring inside a word matches, which the
    // default `unicode61` tokenizer would not (it only matches whole tokens).
    expect(ftsMatches(database, 'nvoi')).toEqual([rowid])
    expect(ftsMatches(database, 'tach')).toEqual([rowid])
    expect(ftsMatches(database, 'receipt')).toEqual([])

    database
      .prepare('UPDATE received_emails SET subject = ?, search_text = ? WHERE id = ?')
      .run('Receipt for April', 'here is the receipt', 'a')
    expect(ftsMatches(database, 'receipt')).toEqual([rowid])
    expect(ftsMatches(database, 'Invoice')).toEqual([])
    expect(ftsMatches(database, 'attached')).toEqual([])

    database.prepare('DELETE FROM received_emails WHERE id = ?').run('a')
    // The index itself must be empty: the AD trigger has to have removed the
    // entry, not merely made the content join stop finding it.
    expect(ftsMatches(database, 'receipt')).toEqual([])
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_fts').get()).toEqual({ n: 0 })
  })

  // Negative controls: each assertion above must be able to fail. Dropping the
  // trigger that maintains the index has to make the corresponding check bite.
  it('notices a dropped delete trigger through the FTS index itself', () => {
    const database = freshDatabase()
    insertEmail(database, { id: 'a', subject: 'Travel receipt', searchText: 'receipt for train' })
    const rowid = rowidOf(database, 'a')
    expect(ftsMatches(database, 'receipt')).toEqual([rowid])

    database.exec('DROP TRIGGER received_emails_ad')
    database.prepare('DELETE FROM received_emails WHERE id = ?').run('a')

    // The row is gone from the content table, but the index still holds it.
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 0 })
    expect(ftsMatches(database, 'receipt')).toEqual([rowid])
  })

  it('notices a dropped update trigger', () => {
    const database = freshDatabase()
    insertEmail(database, { id: 'a', subject: 'Invoice for March', searchText: 'attached' })
    const rowid = rowidOf(database, 'a')
    expect(ftsMatches(database, 'Invoice')).toEqual([rowid])

    database.exec('DROP TRIGGER received_emails_au')
    database.prepare('UPDATE received_emails SET subject = ? WHERE id = ?').run('Receipt for April', 'a')

    // With the mirror trigger gone the index keeps the stale token.
    expect(ftsMatches(database, 'Invoice')).toEqual([rowid])
    expect(ftsMatches(database, 'Receipt')).toEqual([])
  })

  it('enforces foreign keys on the connection `openDatabase` returns', () => {
    const database = freshDatabase()
    insertEmail(database, { id: 'a', subject: 'Hello', searchText: 'hello' })

    // Asserts the connection's own state, with no pragma fiddling here — the
    // test must not set the thing it is checking.
    expect(database.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(() =>
      database
        .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES ('missing', 'x@y.test', 'to')")
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it('deletes attachments and recipients along with their email', () => {
    const database = freshDatabase()
    insertEmail(database, { id: 'a', subject: 'With parts', searchText: 'parts' })
    database
      .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES ('a', 'to@example.test', 'to')")
      .run()
    database
      .prepare(
        `INSERT INTO attachments (id, email_id, resend_attachment_id, filename, created_at)
         VALUES ('att1', 'a', 'ra1', 'report.pdf', ?)`,
      )
      .run(now())

    database.prepare('DELETE FROM received_emails WHERE id = ?').run('a')
    expect(database.prepare('SELECT COUNT(*) AS n FROM email_recipients').get()).toEqual({ n: 0 })
    expect(database.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 0 })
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
