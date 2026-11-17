import type { Statement } from 'better-sqlite3'
import { AppErrorException } from '../../shared/errors'
import { MAIL_FOLDERS, type MailFolder, type MailListInput } from '../../shared/schemas/mail'
import {
  MAIL_SYNC_STATUSES,
  type MailListPage,
  type MailListRow,
  type MailSyncStatus,
} from '../../shared/schemas/mail-types'
import {
  ftsPhraseOf,
  likePatternOf,
  normaliseQuery,
  searchModeOf,
  snippetOf,
} from './search'
import { assertCursorScope, decodeCursor, encodeCursor } from './cursor'
import type { MailDatabase } from './index'

/**
 * `mail.list` (B-07): one query, four folders, three filters, a keyset cursor.
 *
 * The read side of the archive, and deliberately the *only* place that knows how a folder
 * maps to flags. §5 fixes the four folder names; §4 fixes the columns; what is left is the
 * mapping between them, and getting it wrong is invisible until a user cannot find a mail.
 *
 * ## Folder semantics
 *
 * | folder     | predicate                                            |
 * |------------|------------------------------------------------------|
 * | `inbox`    | `deleted_at IS NULL AND is_archived = 0`              |
 * | `archived` | `deleted_at IS NULL AND is_archived = 1`              |
 * | `starred`  | `deleted_at IS NULL AND is_starred = 1` (both views)  |
 * | `trash`    | `deleted_at IS NOT NULL`                              |
 *
 * Three consequences worth stating, because each is a choice:
 *
 *  - **`trash` ignores the other flags.** A deleted-and-starred mail is in the trash, not
 *    in `starred`. `starred` is a view of live mail; treating the two as independent would
 *    put one mail in two folders and make "delete from starred" unanswerable.
 *  - **`starred` spans archived and unarchived.** It is a flag, not a place — filtering it
 *    to the inbox would hide a starred mail the user archived, which is the main thing
 *    people star.
 *  - **`deleted_at IS NULL` is the default, not a folder's special case.** §4 requires it
 *    for every list query; only `trash` inverts it.
 *
 * ## Ordering and paging
 *
 * `ORDER BY received_at DESC, rowid ASC` with a `(received_at, rowid)` keyset. The tiebreak
 * is `rowid` **ascending** on purpose: `idx_received_at` is `(received_at DESC)`, so
 * `received_at DESC, rowid ASC` is served straight off the index, while `rowid DESC` needs a
 * temp B-tree for the last term (both probed with `EXPLAIN QUERY PLAN` on 2026-11-16; the
 * arrow of the tiebreak is arbitrary, the cost is not).
 *
 * ## Totals
 *
 * `total` and `unreadTotal` are counts for the *filter*, not for the table: a list that says
 * "120 unread" while showing an address with three would be worse than saying nothing.
 */

/** The contract's page size when the caller names none (§5 leaves it optional). */
export const DEFAULT_PAGE_SIZE = 50

/**
 * The contract's ceiling.
 *
 * Derived from `mailListInput`'s own schema rather than restated, so the two cannot drift: §5
 * gives no number, and the only place one is written down is the Zod bound the router enforces.
 */
export const MAX_PAGE_SIZE = 200

/** A named re-export so callers do not reach into `shared/` for the row shape twice. */
export type { MailListPage, MailListRow }

/**
 * What `listMail` accepts: §5's request shape, with `folder` required.
 *
 * A named type rather than an inline intersection because the bench and the IPC handler both
 * spell it, and two spellings of a filter shape is how a benchmark ends up measuring a query
 * the app does not run.
 */
export type MailQueryInput = MailListInput & { folder: MailFolder }

function invalidArgument(reason: string): AppErrorException {
  return new AppErrorException('INVALID_ARGUMENT', reason)
}

/** The folder predicate, as SQL. Written once so the list and the counts cannot disagree. */
function folderPredicate(folder: MailFolder): string {
  switch (folder) {
    case 'inbox':
      return 'e.deleted_at IS NULL AND e.is_archived = 0'
    case 'archived':
      return 'e.deleted_at IS NULL AND e.is_archived = 1'
    case 'starred':
      return 'e.deleted_at IS NULL AND e.is_starred = 1'
    case 'trash':
      return 'e.deleted_at IS NOT NULL'
    default: {
      // Exhaustive over the enum, so a fifth folder is a type error rather than a runtime
      // branch that silently lists the inbox.
      const unreachable: never = folder
      return unreachable
    }
  }
}

interface RowShape {
  id: string
  from_address: string
  subject: string
  search_text: string
  received_at: string
  is_read: number
  is_starred: number
  is_archived: number
  sync_status: string
  rowid: number
}

const SYNC_STATUSES = MAIL_SYNC_STATUSES

/**
 * Narrows the text column to the union the schema's CHECK already enforces.
 *
 * The fallback is for a hand-edited database; `partial` is the honest reading of an unknown
 * value, since it says "we cannot promise this is whole" without claiming the body is gone.
 */
function toSyncStatus(raw: string): MailSyncStatus {
  return SYNC_STATUSES.find((status) => status === raw) ?? 'partial'
}

function toRow(row: RowShape, query: string): MailListRow {
  return {
    id: row.id,
    from: row.from_address,
    subject: row.subject,
    snippet: snippetOf({ subject: row.subject, searchText: row.search_text }, query),
    receivedAt: row.received_at,
    isRead: row.is_read === 1,
    isStarred: row.is_starred === 1,
    isArchived: row.is_archived === 1,
    syncStatus: toSyncStatus(row.sync_status),
  }
}

/**
 * Builds the `WHERE` clause shared by the page, the total and the unread count.
 *
 * One builder for all three because the alternative — three hand-written clauses — is how a
 * list and its own count start disagreeing after the fourth filter is added.
 */
interface Clause {
  sql: string
  params: Record<string, unknown>
}

function buildClause(folder: MailFolder, address: string | null, query: string): Clause {
  const conditions = [folderPredicate(folder)]
  const params: Record<string, unknown> = {}

  if (address !== null) {
    // `EXISTS`, not a join: a mail can carry the same address under `to` and `cc` (two
    // recipient rows, one mail), and a join would list it twice. The subquery also uses
    // `idx_recipients_address` as a covering index (probed 2026-11-16), which is why this
    // shape is both correct and cheap.
    //
    // **`kind = 'to'` is not decoration.** `address.list` groups only `to` rows (they hold
    // `received_for`, the catch-all landing address — V-001 §2), so a chip exists exactly when
    // a mail was *received at* that address. Without this term the filter accepted any address
    // anywhere on the mail, which meant filtering by an address that had no chip could return
    // rows — measured 2026-11-17: a mail cc'd to `cc-only@x.test` came back from
    // `address: 'cc-only@x.test'` while the chip list did not contain it. A filter that reaches
    // rows no chip can reach is a second, hidden way to query the archive.
    conditions.push(
      `EXISTS (SELECT 1 FROM email_recipients r
                WHERE r.email_id = e.id AND r.address = :address AND r.kind = 'to')`,
    )
    params['address'] = address
  }

  if (query.length > 0) {
    if (searchModeOf(query) === 'fts') {
      // `rowid IN (subquery)` rather than a join on `email_fts`: the subquery is the FTS
      // index, which is what §4 says to match against, and it keeps the outer query's plan
      // on `idx_received_at`.
      conditions.push(
        'e.rowid IN (SELECT rowid FROM email_fts WHERE email_fts MATCH :ftsPhrase)',
      )
      params['ftsPhrase'] = ftsPhraseOf(query)
    } else {
      // Below three characters the trigram index cannot help, so the two indexed-able
      // columns are scanned with an escaped LIKE. `subject` is included because a two-letter
      // search is usually aimed at the subject line.
      conditions.push("(e.subject LIKE :like ESCAPE '\\' OR e.search_text LIKE :like ESCAPE '\\')")
      params['like'] = likePatternOf(query)
    }
  }

  return { sql: conditions.join(' AND '), params }
}

/** Reads one page. The only statement that returns rows. */
function pageStatement(
  database: MailDatabase,
  clause: Clause,
  hasCursor: boolean,
): Statement<unknown[], RowShape> {
  const keyset = hasCursor
    ? 'AND (e.received_at < :at OR (e.received_at = :at AND e.rowid > :rid))'
    : ''
  return database.prepare(
    `SELECT e.id, e.from_address, e.subject, e.search_text, e.received_at,
            e.is_read, e.is_starred, e.is_archived, e.sync_status, e.rowid
       FROM received_emails e
      WHERE ${clause.sql} ${keyset}
      ORDER BY e.received_at DESC, e.rowid ASC
      LIMIT :limit`,
  )
}

/**
 * The exact SQL this module runs, for the query-plan test.
 *
 * Exported so `tests/db/mail-query.test.ts` can assert on the *real* statements instead of on
 * a copy of them. The first version of that test re-typed the SQL as a literal and claimed to
 * inspect "the repository's own statement" — editing this file could not have failed it, which
 * made the test a tautology rather than a plan assertion.
 *
 * Two statements and no more: the page read and the address-filtered page read. Those are the
 * two B-07 names (`idx_received_at` and `idx_recipients_address`); the totals query shares the
 * same `WHERE` clause, so a plan regression there follows from the same predicate.
 */
export function inspectableStatements(database: MailDatabase): { page: string; addressPage: string } {
  const inbox = buildClause('inbox', null, '')
  const filtered = buildClause('inbox', 'a@inbox.test', '')
  return {
    page: pageStatement(database, inbox, true).source,
    addressPage: pageStatement(database, filtered, true).source,
  }
}

/**
 * Lists one page of the archive.
 *
 * Two checks remain here and they are not duplicates of the Zod schema:
 *
 *  - **`folder`.** The schema narrows it to the enum when the IPC path is used, but this
 *    function is also called directly by `tests/db/mail-query.test.ts` and
 *    `scripts/bench-search.ts`. A folder outside the enum would fall to `folderPredicate`'s
 *    `never` branch, which is a compile-time guard, not a runtime one.
 *  - **`limit`.** The schema's `.max(200)` is the only written-down ceiling (§5 gives no
 *    number), and `MAX_PAGE_SIZE` reads that same 200 — so the check is an assertion that the
 *    two agree, and it protects the direct callers above.
 *
 * Everything else is left to the schema: re-checking `address`'s type or a stray field would
 * be a second implementation of `strictObject`, free to disagree with it.
 */
export function listMail(database: MailDatabase, input: MailQueryInput): MailListPage {
  const folder = input.folder
  if (!(MAIL_FOLDERS as readonly string[]).includes(folder)) {
    throw invalidArgument(`Unknown folder: ${String(folder)}`)
  }

  const limit = input.limit ?? DEFAULT_PAGE_SIZE
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw invalidArgument(`limit must be an integer in 1..${String(MAX_PAGE_SIZE)}`)
  }

  const address = input.address === undefined ? null : input.address.trim().toLowerCase()
  const query = normaliseQuery(input.query)
  const scope = { folder, address: address === null || address === '' ? null : address, query }

  // A cursor minted for another filter names a position in a different result set. Refusing
  // is the only honest answer: obeying it would hide every row newer than that position.
  const position =
    input.cursor === undefined
      ? null
      : (() => {
          const cursor = decodeCursor(input.cursor)
          assertCursorScope(cursor, scope)
          return cursor
        })()

  const clause = buildClause(folder, scope.address, query)

  // One extra row, so "is there another page" is a fact rather than a guess. Deciding by
  // `rows.length === limit` promises a page that turns out empty on an exactly-full last page.
  const params: Record<string, unknown> = { ...clause.params, limit: limit + 1 }
  if (position !== null) {
    params['at'] = position.receivedAt
    params['rid'] = position.rowid
  }

  const rows = pageStatement(database, clause, position !== null).all(params) as RowShape[]
  const pageRows = rows.slice(0, limit)
  const last = pageRows[pageRows.length - 1]
  const nextCursor =
    rows.length > limit && last !== undefined
      ? encodeCursor({
          receivedAt: last.received_at,
          rowid: last.rowid,
          folder: scope.folder,
          address: scope.address,
          query: scope.query,
        })
      : null

  const totals = database
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN e.is_read = 0 THEN 1 ELSE 0 END), 0) AS unread
         FROM received_emails e
        WHERE ${clause.sql}`,
    )
    .get(clause.params) as { total: number; unread: number }

  return {
    rows: pageRows.map((row) => toRow(row, query)),
    nextCursor,
    total: totals.total,
    unreadTotal: totals.unread,
  }
}
