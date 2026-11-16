import { AppErrorException } from '../../shared/errors'
import type { MailFolder } from '../../shared/schemas/mail'

/**
 * The list cursor: a keyset position, not an offset (B-07).
 *
 * §5 fixes the channel's shape (`{ cursor? }` in, `{ rows, nextCursor }` out) but not the
 * token's contents. Three decisions are packed into it, each because leaving it out
 * produces a bug that looks like a product bug:
 *
 *  1. **Position is `(received_at, rowid)`, both parts.** `received_at` alone is not
 *     unique — several mails can share a second, and a cursor on the timestamp either
 *     repeats the middle one or skips it. `rowid` is the tiebreak `idx_received_at` can
 *     serve for free (probed with `EXPLAIN QUERY PLAN`, 2026-11-16: `rowid ASC` needs no
 *     temp B-tree, `id DESC` does).
 *  2. **The scope travels with the position.** A cursor minted for `inbox` resumes at a
 *     `received_at` that means something completely different in `trash`; without the
 *     scope check, re-using a token would silently hide the newest rows of the new view.
 *     So a mismatched cursor is refused with `INVALID_ARGUMENT` rather than obeyed.
 *  3. **The token is opaque.** It is base64 JSON so the renderer cannot be tempted to
 *     build one, and so the format can gain a field without a breaking change — but it is
 *     *not* encrypted or signed, and it does not need to be: it carries no secret, and the
 *     worst a hand-crafted token can do is position a page inside the user's own archive.
 */

/** Where the next page starts. Both terms are compared against the same row. */
export interface CursorPosition {
  /** `received_emails.received_at`, as stored (ISO-8601 text). */
  receivedAt: string
  /** `received_emails.rowid`, the tiebreak inside one timestamp. */
  rowid: number
}

/** A position plus the filter it was minted for. */
export interface Cursor extends CursorPosition {
  folder: MailFolder
  /** The address filter, normalised; `null` when the list was not filtered by address. */
  address: string | null
  /** The search text, normalised; `null` when the list was not searched. */
  query: string | null
}

/** One versioned envelope, so a future field is a bump rather than a silent misread. */
interface CursorPayload {
  v: 1
  /** `received_at` */
  t: string
  /** `rowid` */
  r: number
  /** folder */
  f: string
  /** address */
  a: string | null
  /** query */
  q: string | null
}

function encode(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/** Mints the token for the row a page ended on. */
export function encodeCursor(cursor: Cursor): string {
  return encode({
    v: 1,
    t: cursor.receivedAt,
    r: cursor.rowid,
    f: cursor.folder,
    a: cursor.address,
    q: cursor.query,
  })
}

function invalid(): AppErrorException {
  return new AppErrorException('INVALID_ARGUMENT', 'Invalid list cursor')
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record['v'] === 1 &&
    typeof record['t'] === 'string' &&
    record['t'].length > 0 &&
    typeof record['r'] === 'number' &&
    Number.isSafeInteger(record['r']) &&
    record['r'] >= 0 &&
    typeof record['f'] === 'string' &&
    (record['a'] === null || typeof record['a'] === 'string') &&
    (record['q'] === null || typeof record['q'] === 'string')
  )
}

/**
 * Reads a token back, or refuses it.
 *
 * Refuses rather than falling back to the first page: a cursor the app cannot understand
 * means the caller and the callee disagree about where they are, and quietly restarting
 * would show a page the user has already seen while looking like a successful request.
 */
export function decodeCursor(raw: string): Cursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!isCursorPayload(parsed)) throw invalid()
  return {
    receivedAt: parsed.t,
    rowid: parsed.r,
    folder: parsed.f as MailFolder,
    address: parsed.a,
    query: parsed.q,
  }
}

/**
 * Refuses a cursor that belongs to a different filter than the request.
 *
 * `folder` is compared as a plain string: the schema has already narrowed the request's
 * folder to the enum, and a token naming a folder outside it can only come from a
 * hand-edited value, which the mismatch catches.
 */
export function assertCursorScope(
  cursor: Cursor,
  scope: { folder: MailFolder; address: string | null; query: string | null },
): void {
  if (
    cursor.folder !== scope.folder ||
    cursor.address !== scope.address ||
    cursor.query !== scope.query
  ) {
    throw invalid()
  }
}
