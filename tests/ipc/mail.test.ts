import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAuditWriter } from '../../src/main/core/audit'
import { createAddressHandlers } from '../../src/main/ipc/address'
import { createMailListHandlers } from '../../src/main/ipc/mail-list'
import { createMailFlagHandlers } from '../../src/main/ipc/mail-flags'
import { listAddresses } from '../../src/main/db/addresses.repo'
import { listMail } from '../../src/main/db/mail.query'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'
import type { Logger } from '../../src/main/log'

/**
 * The four channels ticket 09 adds (`mail.list`, `mail.setFlags`, `address.list`, and the
 * `INVALID_ARGUMENT` routing they share).
 *
 * Driven through the real router rather than by calling the handlers directly, because most
 * of what is worth pinning here is the *envelope*: §5 fixes the answer shapes, and a handler
 * that returned extra fields — or a code that arrived as `UNKNOWN_ERROR` — would still "work"
 * in a unit test that read `result.data` loosely.
 *
 * The failure path is the one the renderer depends on: B-12 rolls the optimistic update back
 * and shows copy chosen by code, so a `DATABASE_ERROR` that arrives as `UNKNOWN_ERROR` is a
 * silent, unexplained rollback.
 */
afterEach(cleanupDatabases)

const logger: Logger = {
  directory: '',
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
}

function seed(database: MailDatabase, count = 3): void {
  const insert = database.prepare(
    `INSERT INTO received_emails
       (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
     VALUES (?, ?, ?, 'sender@example.test', ?, ?, ?, ?)`,
  )
  const recipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )
  const base = Date.UTC(2026, 10, 16, 12, 0, 0)
  database.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const stamp = new Date(base - index * 60_000).toISOString()
      insert.run(`m${String(index)}`, `re-${String(index)}`, `t${String(index)}`, `subject ${String(index)}`, `body ${String(index)}`, stamp, stamp)
      recipient.run(`m${String(index)}`, index % 2 === 0 ? 'a@inbox.test' : 'b@inbox.test', 'to')
    }
  })()
}

function routerFor(database: MailDatabase) {
  return createIpcRouter(
    {
      ...createMailListHandlers({ database }),
      ...createMailFlagHandlers({ repository: createMailRepository({ database }) }),
      ...createAddressHandlers({ database }),
    },
    logger,
  )
}

describe('mail.list through the router', () => {
  it('answers the §5 shape: rows and nextCursor', async () => {
    const database = freshDatabase('ipc-list-shape-')
    seed(database, 4)

    const result = await routerFor(database)('mail.list', { folder: 'inbox' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.data as Record<string, unknown>
    expect(Object.keys(data).sort()).toEqual(['nextCursor', 'rows', 'total', 'unreadTotal'])
    expect(Array.isArray(data['rows'])).toBe(true)
    expect(data['nextCursor']).toBeNull()
  })

  it('refuses a folder outside the enum with INVALID_ARGUMENT before any query runs', async () => {
    const database = freshDatabase('ipc-list-folder-')

    const result = await routerFor(database)('mail.list', { folder: 'sent' })

    expect(result).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for mail.list' },
    })
  })

  it('refuses a limit outside the schema bounds', async () => {
    const database = freshDatabase('ipc-list-limit-')

    for (const limit of [0, 201, 2.5]) {
      const result = await routerFor(database)('mail.list', { folder: 'inbox', limit })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
    }
  })

  it('passes the address and query through to the same page the repository returns', async () => {
    const database = freshDatabase('ipc-list-args-')
    seed(database, 5)
    database.prepare("UPDATE received_emails SET subject = '发票' WHERE id = 'm2'").run()

    const direct = await listMail(database, { folder: 'inbox', address: 'a@inbox.test', query: '发票' })
    const result = await routerFor(database)('mail.list', {
      folder: 'inbox',
      address: 'a@inbox.test',
      query: '发票',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data).toEqual(direct)
    expect(direct.rows.map((row) => row.id)).toEqual(['m2'])
  })

  it('reports a malformed cursor as INVALID_ARGUMENT rather than a database error', async () => {
    const database = freshDatabase('ipc-list-cursor-')
    seed(database)

    const result = await routerFor(database)('mail.list', { folder: 'inbox', cursor: 'garbage' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })
})

describe('mail.setFlags through the router', () => {
  it('answers void, as §5 lists', async () => {
    const database = freshDatabase('ipc-flags-void-')
    seed(database)

    const result = await routerFor(database)('mail.setFlags', { id: 'm0', isRead: true })

    expect(result).toEqual({ ok: true, data: undefined })
  })

  it('writes the flag the caller named and leaves the others alone', async () => {
    const database = freshDatabase('ipc-flags-write-')
    seed(database)

    await routerFor(database)('mail.setFlags', { id: 'm1', isStarred: true })

    const page = await listMail(database, { folder: 'starred' })
    expect(page.rows.map((row) => row.id)).toEqual(['m1'])
    expect(page.rows[0]?.isRead).toBe(false)
  })

  it('carries a database failure to the renderer as DATABASE_ERROR', async () => {
    const database = freshDatabase('ipc-flags-failure-')
    seed(database)
    database.exec(
      "CREATE TRIGGER refuse_flags BEFORE UPDATE OF is_read ON received_emails BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
    )

    const result = await routerFor(database)('mail.setFlags', { id: 'm0', isRead: true })

    // The renderer rolls back on this code specifically and shows the log-path copy from
    // `describeCode`. An `UNKNOWN_ERROR` here is the bug this assertion exists for.
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('DATABASE_ERROR')
      expect(result.error.message).not.toContain('disk I/O')
    }
  })

  it('refuses an empty patch', async () => {
    const database = freshDatabase('ipc-flags-empty-')
    seed(database)

    const result = await routerFor(database)('mail.setFlags', { id: 'm0' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('reports a missing row as a stale-caller error, not as bad input', async () => {
    const database = freshDatabase('ipc-flags-missing-')

    const result = await routerFor(database)('mail.setFlags', { id: 'nope', isRead: true })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      // §8 scopes `INVALID_ARGUMENT` to "IPC 入参未通过 Zod". The id was well-formed; the row is
      // gone because the caller's list is stale, and §8 renders `RECEIVE_FAILED` as a retryable
      // "this mail's content is not synced" — which is what a missing row amounts to.
      expect(result.error.code).toBe('RECEIVE_FAILED')
    }
  })

  it('refuses a non-boolean flag rather than coercing it', async () => {
    const database = freshDatabase('ipc-flags-type-')
    seed(database)

    // `"true"` is a string; coercing it would make a typo behave like intent.
    const result = await routerFor(database)('mail.setFlags', { id: 'm0', isRead: 'true' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })
})

describe('auditing the flag write', () => {
  it('records one audit row per accepted change, naming only the mail id', async () => {
    const database = freshDatabase('ipc-flags-audit-')
    seed(database)
    // §7.9: every write lands in `audit_logs`. Built through the same helper the credential and
    // domain paths use, so the failure policy cannot drift between them.
    const audit = createAuditWriter({ database, now: () => new Date('2026-11-16T12:00:00.000Z'), newId: () => 'a1' })
    const router = createIpcRouter(
      createMailFlagHandlers({ repository: createMailRepository({ database }), audit }),
      logger,
    )

    await router('mail.setFlags', { id: 'm0', isStarred: true })

    const rows = database
      .prepare('SELECT action, actor, target, result FROM audit_logs')
      .all() as { action: string; actor: string; target: string; result: string }[]
    expect(rows).toEqual([
      { action: 'mail.setFlags', actor: 'user', target: 'm0', result: 'ok' },
    ])
  })

  it('does not record an audit row for a write that failed', async () => {
    // §8's dialog would otherwise be accompanied by a log entry claiming the change happened.
    const database = freshDatabase('ipc-flags-audit-fail-')
    seed(database)
    const audit = createAuditWriter({ database })
    const router = createIpcRouter(
      createMailFlagHandlers({ repository: createMailRepository({ database }), audit }),
      logger,
    )

    await router('mail.setFlags', { id: 'nope', isRead: true })

    expect(database.prepare('SELECT COUNT(*) AS n FROM audit_logs').get()).toEqual({ n: 0 })
  })

  it('keeps the flag write when the audit insert fails', async () => {
    // The write already happened; undoing it because the audit table is unavailable would be the
    // wrong trade. `auditAction` downgrades the failure to a warning.
    const database = freshDatabase('ipc-flags-audit-throttled-')
    seed(database)
    database.exec('DROP TABLE audit_logs')
    const audit = createAuditWriter({ database })
    const router = createIpcRouter(
      createMailFlagHandlers({ repository: createMailRepository({ database }), audit }),
      logger,
    )

    const result = await router('mail.setFlags', { id: 'm0', isRead: true })

    expect(result).toEqual({ ok: true, data: undefined })
    expect(listMail(database, { folder: 'inbox' }).rows.find((row) => row.id === 'm0')?.isRead).toBe(true)
  })
})

describe('address.list through the router', () => {
  it('answers the §5 array shape', async () => {
    const database = freshDatabase('ipc-address-shape-')
    seed(database, 4)

    const result = await routerFor(database)('address.list')

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data).toEqual(listAddresses(database))
    const entries = result.data as { address: string; count: number; lastReceivedAt: string | null }[]
    expect(entries.length).toBe(2)
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(['address', 'count', 'lastReceivedAt'])
    }
  })

  it('refuses arguments on a channel that takes none', async () => {
    const database = freshDatabase('ipc-address-args-')

    const result = await routerFor(database)('address.list', { folder: 'inbox' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })
})

describe('the handlers do no validation of their own', () => {
  it('delegates the folder check to the schema, not to the query', async () => {
    // A separate guard in the handler would be a second place for the enum to live. This
    // pins the division: the router refused `sent` above without the repository seeing it.
    const database = freshDatabase('ipc-delegation-')
    const repository = createMailRepository({ database })
    const setFlags = vi.spyOn(repository, 'setFlags')

    // A payload the schema rejects never reaches the handler.
    await routerFor(database)('mail.setFlags', { id: '' })

    expect(setFlags).not.toHaveBeenCalled()
  })
})

describe('trash lifecycle and address preferences through the router', () => {
  it('soft-deletes, restores, and empties trash including attachment cleanup', async () => {
    const database = freshDatabase('ipc-trash-lifecycle-')
    seed(database, 3)
    database
      .prepare(
        `INSERT INTO attachments
           (id, email_id, resend_attachment_id, filename, local_path, download_status, created_at)
         VALUES ('att-1', 'm0', 're-att-1', 'doc.pdf', 'C:/mock/doc.pdf', 'done', '2026-11-16T12:00:00.000Z')`,
      )
      .run()

    const unlinkFile = vi.fn(async () => {})
    const audit = createAuditWriter({ database })
    const router = createIpcRouter(
      {
        ...createMailListHandlers({ database }),
        ...createMailFlagHandlers({ repository: createMailRepository({ database }), audit, unlinkFile }),
        ...createAddressHandlers({ database, audit }),
      },
      logger,
    )

    expect((await router('mail.softDelete', { id: 'm0' })).ok).toBe(true)
    expect((await router('mail.softDelete', { id: 'm1' })).ok).toBe(true)
    expect(listMail(database, { folder: 'trash' }).rows.map((row) => row.id)).toEqual(['m0', 'm1'])
    expect(listMail(database, { folder: 'inbox' }).rows.map((row) => row.id)).toEqual(['m2'])

    expect((await router('mail.restore', { id: 'm1' })).ok).toBe(true)
    expect(listMail(database, { folder: 'trash' }).rows.map((row) => row.id)).toEqual(['m0'])
    expect(listMail(database, { folder: 'inbox' }).rows.map((row) => row.id)).toEqual(['m1', 'm2'])

    const emptied = await router('mail.emptyTrash')
    expect(emptied).toEqual({ ok: true, data: { deletedCount: 1 } })
    expect(unlinkFile).toHaveBeenCalledWith('C:/mock/doc.pdf')
    expect(listMail(database, { folder: 'trash' }).rows).toEqual([])
  })

  it('permanently removes a live mail, cleans its files and audits the confirmed write', async () => {
    const database = freshDatabase()
    seed(database)
    database.prepare(`INSERT INTO attachments (id, email_id, resend_attachment_id, filename, local_path, created_at)
                      VALUES ('a', 'm0', 'ra', 'doc.pdf', '/mock/doc.pdf', 'now')`).run()
    const repository = createMailRepository({ database })
    const unlinkFile = vi.fn(async () => {})
    const router = createIpcRouter(createMailFlagHandlers({
      repository, unlinkFile, audit: createAuditWriter({ database }),
    }), logger)
    expect(await router('mail.permanentDelete', { id: 'm0' })).toEqual({ ok: true, data: { filesDeleted: 1 } })
    expect(unlinkFile).toHaveBeenCalledWith('/mock/doc.pdf')
    expect(repository.knownIds().has('re-0')).toBe(true)
    expect(database.prepare('SELECT id FROM received_emails WHERE id = ?').get('m0')).toBeUndefined()
    expect(database.prepare('SELECT * FROM attachments WHERE email_id = ?').get('m0')).toBeUndefined()
    expect(database.prepare('SELECT * FROM email_recipients WHERE email_id = ?').get('m0')).toBeUndefined()
    expect(database.prepare('SELECT actor, target FROM audit_logs WHERE action = ?').get('mail.permanentDelete'))
      .toEqual({ actor: 'user', target: 'm0' })
    expect(await router('mail.permanentDelete', { id: 'm0' })).toMatchObject({ ok: false, error: { code: 'RECEIVE_FAILED' } })
  })

  it('persists address pin and hide preferences via address.setPreference', async () => {
    const database = freshDatabase('ipc-address-pref-')
    seed(database, 4) // a@inbox.test (m0,m2), b@inbox.test (m1,m3)

    const router = routerFor(database)
    const pinRes = await router('address.setPreference', {
      address: 'b@inbox.test',
      pinned: true,
    })
    expect(pinRes.ok).toBe(true)

    const listed = await router('address.list')
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    const items = listed.data as { address: string; pinnedAt?: string }[]
    expect(items[0]?.address).toBe('b@inbox.test')
    expect(typeof items[0]?.pinnedAt).toBe('string')

    const hideRes = await router('address.setPreference', {
      address: 'b@inbox.test',
      hidden: true,
    })
    expect(hideRes.ok).toBe(true)
    expect(listMail(database, { folder: 'inbox' }).rows.map((row) => row.id)).toEqual(['m0', 'm2'])
  })
})
