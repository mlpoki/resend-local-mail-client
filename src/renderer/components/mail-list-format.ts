/**
 * What a list row says, as decisions rather than template branches.
 *
 * Three things here are *claims about the user's mail*, so each lives in a function a test
 * can call instead of in markup:
 *
 *  1. **The time.** A list sorted by `received_at` shows the newest first, so the useful
 *     granularity changes with age — a time of day for today, a date for this year, a year
 *     for older. Rendering a raw ISO string would be both unreadable and misleading (it is
 *     UTC, not local).
 *  2. **The sender.** `from_address` may be `Name <addr>` (B-03 measured that real mail is
 *     usually a bare address, but the other shape must not render as `Name <addr>` verbatim
 *     in a narrow column).
 *  3. **Unread emphasis.** A row that has not been read is the one thing the list is scanned
 *     for, so the decision is a named boolean rather than a CSS class chosen in the template.
 */

import type { MailFolder } from '../../shared/schemas/mail'

/** A trimmed display form of a sender: the display name when there is one, else the address. */
export function senderLabel(raw: string): string {
  const trimmed = raw.trim()
  const angled = /^(.*?)<([^<>]*)>\s*$/.exec(trimmed)
  if (angled === null) return trimmed.length === 0 ? '（未知发件人）' : trimmed

  const name = (angled[1] ?? '').trim().replace(/^"(.*)"$/s, '$1').trim()
  // A bare `<>` around an address with no display name reads as noise in a narrow column.
  if (name.length === 0) {
    const address = (angled[2] ?? '').trim()
    return address.length === 0 ? '（未知发件人）' : address
  }
  return name
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * A short, local-time label for a mail's timestamp.
 *
 * `now` is injected so the test is not clock-dependent — and so the same function can be
 * used by a renderer that re-renders on a poll without the label flapping between two calls.
 *
 * Three shapes, by distance from `now`:
 *
 *  - under a minute: 「刚刚」, because "0 分钟前" reads as broken;
 *  - under a day and the same calendar day: `14:05`;
 *  - within this year: `11月16日 14:05`;
 *  - older: `2025-11-16`.
 *
 * An unparseable timestamp falls back to the raw string rather than to "Invalid Date": the
 * row has to say something, and the raw value at least matches what is in the database.
 */
export function receivedLabel(receivedAt: string, now: Date): string {
  const parsed = new Date(receivedAt)
  if (Number.isNaN(parsed.getTime())) return receivedAt

  const elapsed = now.getTime() - parsed.getTime()
  if (elapsed >= 0 && elapsed < MINUTE) return '刚刚'

  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate()

  const time = `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  if (sameDay) return time
  if (parsed.getFullYear() === now.getFullYear()) {
    return `${String(parsed.getMonth() + 1)}月${String(parsed.getDate())}日 ${time}`
  }
  return `${String(parsed.getFullYear())}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`
}

/**
 * Whether a row should be drawn as unread.
 *
 * One input: the archive's `isRead`, which the store keeps optimistically current. An earlier
 * version took a second "is this row currently being viewed" flag and every caller passed
 * `false`, so the parameter was dead code that implied a rule nobody implemented. Reading a
 * mail updates `isRead`, which is the honest single source.
 */
export function isUnread(row: { isRead: boolean }): boolean {
  return !row.isRead
}

/**
 * The four folders §5 allows, in the order the UI shows them.
 *
 * The order is **not** §5's: the spec lists `inbox | archived | starred | trash` in the order
 * the union is declared, which is a type-level detail. The tab strip groups by what a reader
 * is looking for — the inbox first, then the two ways mail is kept, then the trash — so the
 * adjacent `archived`/`starred` pair reads as "where it went" rather than being split by the
 * inbox.
 */
export const FOLDER_TABS: readonly { folder: MailFolder; label: string }[] = [
  { folder: 'inbox', label: '收件箱' },
  { folder: 'starred', label: '星标' },
  { folder: 'archived', label: '归档' },
  { folder: 'trash', label: '回收站' },
]

/**
 * The one-line status for a mail whose body never arrived (`sync_status='failed'`).
 *
 * §8 requires the row to say 「内容未同步」 with a retry entry point; `complete` and
 * `partial` rows say nothing, because a normal mail should not carry a badge.
 */
export function syncBadge(syncStatus: 'complete' | 'partial' | 'failed'): string | null {
  if (syncStatus === 'failed') return '内容未同步'
  // `partial` means some parts are missing (an inline image that could not be fetched); the
  // body itself is whole, so the row does not need to shout about it.
  return null
}
