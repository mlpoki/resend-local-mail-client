import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from './temporary-database'
import { inspectableStatements, listMail, MAX_PAGE_SIZE } from '../../src/main/db/mail.query'
import { listAddresses, setAddressPreference } from '../../src/main/db/addresses.repo'
import { encodeCursor } from '../../src/main/db/cursor'
import { AppErrorException } from '../../src/shared/errors'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-07: one list query, four folders, three filters, and a cursor that neither repeats
 * nor skips.
 *
 * The rules §4 and §5 fix, each tested against the way the naive version breaks:
 *
 *  - **`deleted_at IS NULL` is the default.** A soft-deleted mail reappearing in the
 *    inbox is the failure mode §6.5 exists to prevent.
 *  - **`folder` is a closed enum.** Anything else returns `INVALID_ARGUMENT` rather than
 *    silently listing the inbox, because a typo'd folder that "works" is a filter the
 *    user believes is applied.
 *  - **`inbox` and `trash` are complements, not two independent flags.** `inbox` means
 *    "not archived and not deleted"; `archived` means "archived and not deleted"; `trash`
 *    means deleted, whatever the flags say. Otherwise a deleted-but-starred mail would
 *    appear in `starred` and could not be found in the trash.
 *  - **The cursor is a keyset on `(received_at, rowid)`, not an offset.** Offsets skip
 *    or repeat a row whenever mail arrives between two pages — which, at a 10-second
 *    poll, is the normal case and not the edge case.
 *  - **`limit` is clamped to the contract's bounds** (1..200 by schema; the query refuses
 *    outside that rather than returning whatever it was told).
 *
 * Why `rowid` and not `id` as the tiebreak: `idx_received_at` is `(received_at DESC)`, so
 * a `received_at DESC, <rowid> ASC` order is served straight off the index, while
 * `id DESC` needs a temp B-tree for the last term (probed with `EXPLAIN QUERY PLAN`,
 * 2026-11-16). Both are correct; only one is free.
 */
afterEach(cleanupDatabases)

const MAIL_COUNT = 7

/**
 * Seeds `MAIL_COUNT` mails with distinct timestamps, newest first, plus their recipients.
 *
 * Timestamps descend with the index (`m0` is newest) and are one minute apart, so no two
 * rows share a `received_at` unless a test deliberately makes them — which is exactly
 * what the tiebreak tests do afterwards.
 */
function seed(database: MailDatabase, count = MAIL_COUNT): void {
  const insert = database.prepare(
    `INSERT INTO received_emails
       (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const recipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )
  const base = Date.UTC(2026, 10, 16, 12, 0, 0)
  database.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const stamp = new Date(base - index * 60_000).toISOString()
      insert.run(
        `m${String(index)}`,
        `re-${String(index)}`,
        `t${String(index)}`,
        index % 2 === 0 ? 'alice@example.test' : 'bob@example.test',
        `subject ${String(index)}`,
        `body ${String(index)}`,
        stamp,
        stamp,
      )
      recipient.run(`m${String(index)}`, index % 2 === 0 ? 'a@inbox.test' : 'b@inbox.test', 'to')
    }
  })()
}

/** One mail's flags, set directly: these tests are about the read side. */
function setFlags(
  database: MailDatabase,
  id: string,
  flags: { read?: boolean; starred?: boolean; archived?: boolean; deletedAt?: string | null },
): void {
  database
    .prepare(
      `UPDATE received_emails
          SET is_read = COALESCE(?, is_read),
              is_starred = COALESCE(?, is_starred),
              is_archived = COALESCE(?, is_archived),
              deleted_at = COALESCE(?, deleted_at)
        WHERE id = ?`,
    )
    .run(
      flags.read === undefined ? null : flags.read ? 1 : 0,
      flags.starred === undefined ? null : flags.starred ? 1 : 0,
      flags.archived === undefined ? null : flags.archived ? 1 : 0,
      flags.deletedAt === undefined ? null : flags.deletedAt,
      id,
    )
}

/** The ids a page returned, in order. */
function idsOf(page: { rows: { id: string }[] }): string[] {
  return page.rows.map((row) => row.id)
}

describe('folder filters', () => {
  it('shows unarchived, undeleted mail in the inbox', async () => {
    const database = freshDatabase('mail-query-inbox-')
    seed(database)
    setFlags(database, 'm1', { archived: true })
    setFlags(database, 'm2', { deletedAt: '2026-11-16T12:00:00.000Z' })

    expect(idsOf(listMail(database, { folder: 'inbox' }))).toEqual([
      'm0',
      'm3',
      'm4',
      'm5',
      'm6',
    ])
  })

  it('shows only unread, non-deleted mail in the unread folder', async () => {
    const database = freshDatabase('mail-query-unread-')
    seed(database)
    setFlags(database, 'm1', { read: true })
    setFlags(database, 'm2', { deletedAt: '2026-11-16T12:00:00.000Z' })
    setFlags(database, 'm3', { archived: true })

    expect(idsOf(listMail(database, { folder: 'unread' }))).toEqual([
      'm0',
      'm3',
      'm4',
      'm5',
      'm6',
    ])
  })

  it('shows only archived mail in the archive', async () => {
    const database = freshDatabase('mail-query-archived-')
    seed(database)
    setFlags(database, 'm1', { archived: true })
    setFlags(database, 'm2', { archived: true, deletedAt: '2026-11-16T12:00:00.000Z' })

    // The deleted-and-archived row is in the trash, not here.
    expect(idsOf(listMail(database, { folder: 'archived' }))).toEqual(['m1'])
  })

  it('shows starred mail across both inbox and archive', async () => {
    const database = freshDatabase('mail-query-starred-')
    seed(database)
    setFlags(database, 'm0', { starred: true })
    setFlags(database, 'm3', { starred: true, archived: true })
    // Starred *and* deleted stays in the trash: `starred` is a view of live mail.
    setFlags(database, 'm5', { starred: true, deletedAt: '2026-11-16T12:00:00.000Z' })

    expect(idsOf(listMail(database, { folder: 'starred' }))).toEqual(['m0', 'm3'])
  })

  it('shows deleted mail in the trash whatever its other flags say', async () => {
    const database = freshDatabase('mail-query-trash-')
    seed(database)
    setFlags(database, 'm2', { deletedAt: '2026-11-16T12:00:00.000Z' })
    setFlags(database, 'm4', { deletedAt: '2026-11-16T11:00:00.000Z', archived: true, starred: true })

    expect(idsOf(listMail(database, { folder: 'trash' }))).toEqual(['m2', 'm4'])
  })

  it('excludes hidden address mails from inbox, unread, and starred while keeping archived and trash', async () => {
    const database = freshDatabase('mail-query-hidden-addr-')
    seed(database) // m0,m2,m4,m6 -> a@inbox.test; m1,m3,m5 -> b@inbox.test
    setFlags(database, 'm0', { starred: true })
    setFlags(database, 'm1', { starred: true })
    setFlags(database, 'm2', { archived: true })
    setFlags(database, 'm4', { deletedAt: '2026-11-16T12:00:00.000Z' })

    setAddressPreference(database, { address: 'a@inbox.test', hidden: true })

    expect(idsOf(listMail(database, { folder: 'inbox' }))).toEqual(['m1', 'm3', 'm5'])
    expect(idsOf(listMail(database, { folder: 'unread' }))).toEqual(['m1', 'm3', 'm5'])
    expect(idsOf(listMail(database, { folder: 'starred' }))).toEqual(['m1'])
    expect(idsOf(listMail(database, { folder: 'archived' }))).toEqual(['m2'])
    expect(idsOf(listMail(database, { folder: 'trash' }))).toEqual(['m4'])
  })

  it('never shows a deleted row in the inbox, and a deleted row is not a hole in paging', async () => {
    const database = freshDatabase('mail-query-deleted-paging-')
    seed(database)
    // Delete a row that sits in the middle of the first page's window.
    setFlags(database, 'm1', { deletedAt: '2026-11-16T12:00:00.000Z' })

    const first = listMail(database, { folder: 'inbox', limit: 2 })
    expect(idsOf(first)).toEqual(['m0', 'm2'])

    const cursor = first.nextCursor
    if (cursor === null) throw new Error('expected a next page')
    const second = listMail(database, { folder: 'inbox', limit: 2, cursor })
    expect(idsOf(second)).toEqual(['m3', 'm4'])
  })

  it('refuses a folder outside the enum', async () => {
    const database = freshDatabase('mail-query-folder-')

    for (const folder of ['drafts', 'sent', 'INBOX', '']) {
      expect(() => listMail(database, { folder: folder as never })).toThrow(AppErrorException)
    }
  })
})

describe('limit bounds', () => {
  it('defaults to a page that fits the list', async () => {
    const database = freshDatabase('mail-query-default-')
    seed(database, 60)

    const page = listMail(database, { folder: 'inbox' })

    // 50 is the page size the sync path also uses; a default that differs from it would
    // make "one screen" mean two different things.
    expect(page.rows).toHaveLength(50)
    expect(page.nextCursor).not.toBeNull()
  })

  it('accepts 1 and 200, and refuses 0 and 201', async () => {
    const database = freshDatabase('mail-query-limit-')
    seed(database, 3)

    expect(listMail(database, { folder: 'inbox', limit: 1 }).rows).toHaveLength(1)
    expect(MAX_PAGE_SIZE).toBe(200)
    expect(listMail(database, { folder: 'inbox', limit: 200 }).rows).toHaveLength(3)

    for (const limit of [0, -1, 201, 1.5, Number.NaN]) {
      expect(() => listMail(database, { folder: 'inbox', limit })).toThrow(AppErrorException)
    }
  })
})

describe('filter combinations', () => {
  it('narrows by address and folder together', async () => {
    const database = freshDatabase('mail-query-combo-')
    seed(database)
    setFlags(database, 'm2', { archived: true })

    // Even indices are `a@inbox.test`: m0, m2, m4, m6 — of which m2 is archived.
    expect(idsOf(listMail(database, { folder: 'inbox', address: 'a@inbox.test' }))).toEqual([
      'm0',
      'm4',
      'm6',
    ])
    expect(idsOf(listMail(database, { folder: 'archived', address: 'a@inbox.test' }))).toEqual([
      'm2',
    ])
  })

  it('narrows by address and search together', async () => {
    const database = freshDatabase('mail-query-address-query-')
    seed(database)
    database.prepare("UPDATE received_emails SET subject = '发票 3' WHERE id = 'm3'").run()

    // m3 belongs to b; searching for it from a's view must find nothing.
    expect(idsOf(listMail(database, { folder: 'inbox', address: 'a@inbox.test', query: '发票' }))).toEqual([])
    expect(idsOf(listMail(database, { folder: 'inbox', address: 'b@inbox.test', query: '发票' }))).toEqual(['m3'])
  })

  it('lower-cases the address filter, so a capitalised view is the same view', async () => {
    const database = freshDatabase('mail-query-address-case-')
    seed(database)

    expect(idsOf(listMail(database, { folder: 'inbox', address: 'A@Inbox.Test' }))).toEqual([
      'm0',
      'm2',
      'm4',
      'm6',
    ])
  })

  it('returns one row per mail when a mail has the address under two kinds', async () => {
    const database = freshDatabase('mail-query-address-dup-')
    seed(database)
    // The same address as both `to` and `cc` is two rows in `email_recipients` and one mail
    // in the list; a plain join would show it twice.
    database
      .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES ('m0', 'a@inbox.test', 'cc')")
      .run()

    expect(idsOf(listMail(database, { folder: 'inbox', address: 'a@inbox.test' }))).toEqual([
      'm0',
      'm2',
      'm4',
      'm6',
    ])
  })

  it('does not filter by an address that only appears under cc', () => {
    // The review round's finding, measured 2026-11-17: `address.list` groups only `kind='to'`
    // rows (they hold `received_for`, the actual landing address), but the filter used to accept
    // any kind. So `address: 'cc-only@…'` returned the mail while no chip existed for it — a
    // filter that reaches rows no chip can reach is a hidden second way to query the archive.
    const database = freshDatabase('mail-query-address-cc-only-')
    seed(database)
    database
      .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES ('m1', 'cc-only@inbox.test', 'cc')")
      .run()

    expect(idsOf(listMail(database, { folder: 'inbox', address: 'cc-only@inbox.test' }))).toEqual([])
    // And the address really is absent from the chip list, which is what made the mismatch
    // invisible: no chip to click, but the filter still worked.
    expect(listAddresses(database).map((entry) => entry.address)).not.toContain('cc-only@inbox.test')
  })
})

describe('cursor paging', () => {
  it('walks the whole folder without repeating or skipping a row', async () => {
    const database = freshDatabase('mail-query-paging-')
    seed(database, 25)

    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = listMail(database, {
        folder: 'inbox',
        limit: 4,
        ...(cursor === null ? {} : { cursor }),
      })
      seen.push(...idsOf(page))
      cursor = page.nextCursor
      pages += 1
      expect(pages).toBeLessThan(20)
    } while (cursor !== null)

    expect(seen).toHaveLength(25)
    expect(new Set(seen).size).toBe(25)
    // Newest first, all the way down: the order must not restart on page 2.
    expect(seen).toEqual(Array.from({ length: 25 }, (_unused, index) => `m${String(index)}`))
  })

  it('does not skip a row that arrives on page one while page two is being read', async () => {
    const database = freshDatabase('mail-query-paging-insert-')
    seed(database, 6)

    const first = listMail(database, { folder: 'inbox', limit: 2 })
    expect(idsOf(first)).toEqual(['m0', 'm1'])

    // New mail arrives between the two requests — the normal case at a 10s poll. An
    // offset cursor would shift the window by one and drop `m2` entirely.
    database
      .prepare(
        `INSERT INTO received_emails
           (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
         VALUES ('m-new', 're-new', 't-new', 'carol@example.test', 'brand new', 'new',
                 '2026-11-16T12:30:00.000Z', '2026-11-16T12:30:00.000Z')`,
      )
      .run()

    const cursor = first.nextCursor
    if (cursor === null) throw new Error('expected a next page after two of six rows')
    const second = listMail(database, { folder: 'inbox', limit: 2, cursor })

    expect(idsOf(second)).toEqual(['m2', 'm3'])
  })

  it('separates two mails that share a timestamp', async () => {
    const database = freshDatabase('mail-query-tie-')
    const insert = database.prepare(
      `INSERT INTO received_emails
         (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
       VALUES (?, ?, ?, 'sender@example.test', ?, ?, ?, ?)`,
    )
    // Three mails with the same `received_at` — seconds-resolution sources do this, and a
    // cursor keyed on the timestamp alone would either repeat or skip the middle one.
    for (const id of ['tie-a', 'tie-b', 'tie-c']) {
      insert.run(id, `re-${id}`, `th-${id}`, id, id, '2026-11-16T12:00:00.000Z', '2026-11-16T12:00:00.000Z')
    }

    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page = listMail(database, {
        folder: 'inbox',
        limit: 1,
        ...(cursor === null ? {} : { cursor }),
      })
      seen.push(...idsOf(page))
      cursor = page.nextCursor
    } while (cursor !== null)

    expect(seen.sort()).toEqual(['tie-a', 'tie-b', 'tie-c'])
  })

  it('reports no next page on the last page', async () => {
    const database = freshDatabase('mail-query-last-')
    seed(database, 4)

    const page = listMail(database, { folder: 'inbox', limit: 4 })
    expect(page.nextCursor).toBeNull()
    // An exactly-full last page must still say "done": deciding by "rows === limit" would
    // promise another page that turns out empty.
    expect(page.rows).toHaveLength(4)
  })

  it('refuses a cursor it did not mint', async () => {
    const database = freshDatabase('mail-query-bad-cursor-')

    const foreign = encodeCursor({
      receivedAt: '2026-11-16T12:00:00.000Z',
      rowid: 1,
      folder: 'trash',
      address: null,
      query: null,
    })
    for (const cursor of ['not-a-cursor', '', 'AAAA', foreign]) {
      expect(() => listMail(database, { folder: 'inbox', cursor })).toThrow(AppErrorException)
    }
  })

  it('refuses a cursor minted for a different folder or filter', async () => {
    const database = freshDatabase('mail-query-scope-cursor-')
    seed(database, 6)

    const inboxPage = listMail(database, { folder: 'inbox', limit: 2 })
    const cursor = inboxPage.nextCursor
    if (cursor === null) throw new Error('expected a next page')

    // Re-using the cursor elsewhere would resume mid-way through a different result set,
    // which silently hides the newest rows of the new view.
    expect(() => listMail(database, { folder: 'archived', cursor })).toThrow(AppErrorException)
    expect(() => listMail(database, { folder: 'inbox', address: 'a@inbox.test', cursor })).toThrow(
      AppErrorException,
    )
  })
})

describe('row shape', () => {
  it('carries what a list row renders, without the body', async () => {
    const database = freshDatabase('mail-query-shape-')
    seed(database)
    setFlags(database, 'm0', { read: true, starred: true })

    const page = listMail(database, { folder: 'inbox', limit: 1 })
    const row = page.rows[0]
    if (row === undefined) throw new Error('expected a row')

    expect(row).toMatchObject({
      id: 'm0',
      from: 'alice@example.test',
      subject: 'subject 0',
      isRead: true,
      isStarred: true,
      isArchived: false,
      receivedAt: '2026-11-16T12:00:00.000Z',
    })
    // A list row is not a detail: shipping bodies to the renderer for 200 rows would put
    // megabytes across the IPC boundary to render two lines.
    expect(row).not.toHaveProperty('htmlBody')
    expect(row).not.toHaveProperty('textBody')
    expect(row.snippet.length).toBeLessThanOrEqual(140)
  })

  it('reports a total for the current filter, so the list can say how much is behind it', async () => {
    const database = freshDatabase('mail-query-total-')
    seed(database, 9)
    setFlags(database, 'm0', { archived: true })

    const page = listMail(database, { folder: 'inbox', limit: 2 })

    expect(page.rows).toHaveLength(2)
    expect(page.total).toBe(8)
    expect(page.unreadTotal).toBe(8)
  })

  it('counts unread for the filter, not for the whole table', async () => {
    const database = freshDatabase('mail-query-unread-')
    seed(database)
    setFlags(database, 'm0', { read: true })
    setFlags(database, 'm2', { archived: true })

    const page = listMail(database, { folder: 'inbox' })

    // Seven mails; m2 is archived out of the inbox, leaving six; m0 is read, leaving five.
    // A count taken over the whole table would say seven, and one taken before the folder
    // filter would say six.
    expect(page.total).toBe(6)
    expect(page.unreadTotal).toBe(5)
  })
})

describe('query plans', () => {
  /** The plan details for one statement, as SQLite reports them. */
  function planOf(database: MailDatabase, sql: string, params: Record<string, unknown>): string {
    const rows = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[]
    return rows.map((row) => row.detail).join('\n')
  }

  /**
   * B-07 asks for `EXPLAIN QUERY PLAN` to prove the two indexes are used, and these assertions
   * run against the SQL `mail.query.ts` actually prepares — obtained from
   * {@link inspectableStatements} rather than re-typed here.
   *
   * That distinction is the difference between a test and a tautology. The first version copied
   * the statement as a string literal, so it would keep passing no matter what the repository
   * ran; the negative control at the bottom proves this version bites.
   */
  /**
   * Parameter values for the plan queries.
   *
   * Arbitrary on purpose: a query plan depends on the statement's shape and the schema's
   * indexes, not on the values bound to it.
   */
  const planParams = () => ({
    at: '2026-11-16T12:00:00.000Z',
    rid: 5,
    limit: 21,
    address: 'a@inbox.test',
  })

  it('serves the inbox page off idx_received_at with no temp sort', () => {
    const database = freshDatabase('mail-query-plan-')
    seed(database, 3)
    const { page } = inspectableStatements(database)

    const detail = planOf(database, page, planParams())

    expect(detail).toContain('idx_received_at')
    // The tiebreak has to be served by the index too: `TEMP B-TREE FOR ... ORDER BY` means the
    // whole filtered set is materialised before the first row comes back.
    expect(detail).not.toContain('TEMP B-TREE')
  })

  it('resolves the address filter through an index, never by scanning recipients', () => {
    const database = freshDatabase('mail-query-plan-address-')
    seed(database, 3)
    const { addressPage } = inspectableStatements(database)

    const detail = planOf(database, addressPage, planParams())

    // B-07 names `idx_recipients_address` as the index this filter should use, and the assertion
    // is about *the cost shape* rather than the index name, because the name is not the only
    // honest answer.
    //
    // Measured 2026-11-17 after adding `kind = 'to'` to close a correctness gap: SQLite switched
    // to the table's PRIMARY KEY `(email_id, address, kind)` — also covering, also indexed, and
    // *faster* on a 20k archive (p95 0.19 ms vs 0.24 ms) because it is already positioned by
    // `email_id` from the outer row and does not have to seek the address segment. Asserting the
    // literal name would have failed on a better plan.
    //
    // What must not happen is the one thing both index choices rule out: a `SCAN r` over the
    // recipients table for every row.
    expect(detail).toMatch(/idx_recipients_address|sqlite_autoindex_email_recipients/)
    expect(detail).not.toMatch(/SCAN r\b/)
  })

  it('notices when the keyset loses its index', () => {
    // Negative control: the assertions above must be able to fail. Reversing the tiebreak to
    // `rowid DESC` is the exact regression they exist for — it is still *correct*, and it costs
    // a temp B-tree over the filtered set.
    const database = freshDatabase('mail-query-plan-negative-')
    seed(database, 3)
    const { page } = inspectableStatements(database)
    const broken = page.replace('e.rowid > :rid', 'e.rowid < :rid').replace('e.rowid ASC', 'e.rowid DESC')

    expect(broken).not.toBe(page)
    expect(planOf(database, broken, planParams())).toContain('TEMP B-TREE')
  })
})

describe('argument validation', () => {
  it('rejects a folder and a limit the contract does not allow', () => {
    const database = freshDatabase('mail-query-extra-')

    // These two are checked here as well as in the schema because `listMail` is called directly
    // by the bench and by these tests; a stray *field* is not, because that would be a second
    // implementation of `strictObject`.
    expect(() => listMail(database, { folder: 'inbox', limit: 0 })).toThrow(AppErrorException)
    expect(() => listMail(database, { folder: 'nope' as never })).toThrow(AppErrorException)
  })
})
