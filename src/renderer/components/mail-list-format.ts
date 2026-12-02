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
export const FOLDER_TABS: readonly {
  folder: MailFolder
  label: string
  icon: 'inbox' | 'mailUnread' | 'star' | 'archive' | 'trash'
}[] = [
  { folder: 'inbox', label: '收件箱', icon: 'inbox' },
  { folder: 'unread', label: '未读', icon: 'mailUnread' },
  { folder: 'starred', label: '星标', icon: 'star' },
  { folder: 'archived', label: '归档', icon: 'archive' },
  { folder: 'trash', label: '回收站', icon: 'trash' },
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

/**
 * Which row a keyboard move lands on.
 *
 * A mail list is scanned with the arrow keys, and getting the *edges* wrong is the difference
 * between "I can drive this" and "the focus keeps escaping into the sidebar":
 *
 *  - **`up` at the first row stays on the first row.** Wrapping to the bottom looks like a
 *    jump into unrelated mail; the conventional behaviour (and what every mail client does) is
 *    to stop.
 *  - **`down` at the last row triggers `loadMore` instead of moving.** The list is paged, so
 *    "there is nothing below" is usually false — it means "not loaded yet". Returning `null`
 *    here lets the caller fetch and *keep the cursor put*, so the next `down` continues into the
 *    new rows rather than skipping them.
 *  - **No current row starts at the top, `down` starts at the bottom.** A reader who tabs into
 *    the list and presses ↑ is reaching for the newest mail; `up` with no selection also starts
 *    at the top, so either key begins somewhere sensible instead of doing nothing.
 *
 * `count` is the rows currently rendered, not the filter's total: the cursor can only move
 * through what is on screen.
 */
export type MoveDirection = 'up' | 'down'

export interface MoveResult {
  /** The index to focus, or `null` when there is nothing to move to. */
  index: number | null
  /** True when the caller should fetch the next page and keep the cursor where it is. */
  loadMore: boolean
}

export function moveFocus(current: number | null, direction: MoveDirection, count: number): MoveResult {
  // An empty list cannot hold a cursor; asking for a page is the only useful thing to do.
  if (count <= 0) return { index: null, loadMore: false }

  if (current === null) {
    return { index: direction === 'down' ? count - 1 : 0, loadMore: false }
  }

  if (direction === 'down') {
    if (current >= count - 1) return { index: count - 1, loadMore: true }
    return { index: current + 1, loadMore: false }
  }

  // `up` past the top stays put rather than wrapping.
  return { index: Math.max(0, current - 1), loadMore: false }
}

/**
 * Whether a keydown came from somewhere text is being typed.
 *
 * The one rule the arrow-key handler needs to get right: inside a text field the caret belongs to
 * the field, everywhere else the arrows belong to the list. Expressed as a predicate over the
 * three things that make an element a text sink, so the component's handler stays one branch.
 *
 * `closest` is the primary test and the tags are the fallback: `closest` also covers a nested
 * span inside a contenteditable, which an exact tag check would miss.
 */
export function isTypingTarget(target: {
  tagName: string
  isContentEditable: boolean
  closest(selector: string): unknown | null
}): boolean {
  if (target.isContentEditable) return true
  if (target.closest('input, textarea, [contenteditable="true"]') !== null) return true
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
}

/**
 * How many address chips to show before the rest collapse behind a toggle.
 *
 * Measured 2026-11-17 on the real account: 24 chips. Every catch-all prefix that ever received
 * mail becomes one, so this grows with usage and by default ate most of the pane's height
 * before the first mail was visible.
 *
 * A number rather than "fit whatever wraps" because the toggle needs a stable threshold to say
 * 「还有 16 个」; a layout-driven count would be unknowable in a test.
 */
export const ADDRESS_CHIP_LIMIT = 8
export const SIDEBAR_ADDRESS_LIMIT = 4

export interface ChipSlice<T> {
  /** The chips to render now. */
  shown: T[]
  /** How many are hidden, for the toggle's label. `0` means the toggle is not needed. */
  hidden: number
  /** Whether the user has asked for all of them. */
  expanded: boolean
  /** Which way the toggle flips. */
  toggleLabel: string | null
}

/**
 * The visible slice of the address chips.
 *
 * Collapsing is a presentational choice and stays out of the store: the store holds the list,
 * the pane decides how much of it to draw. When the *filter* targets a chip that would be
 * hidden, that chip is pulled into view — otherwise the active filter would be invisible and
 * clearing it would mean expanding first.
 */
export function visibleChips<T extends { address: string }>(
  chips: readonly T[],
  activeAddress: string | null,
  expanded: boolean,
  limit: number = ADDRESS_CHIP_LIMIT,
): ChipSlice<T> {
  if (expanded || chips.length <= limit) {
    return { shown: [...chips], hidden: 0, expanded, toggleLabel: null }
  }

  const shown = chips.slice(0, limit)
  const active = activeAddress === null ? undefined : chips.find((chip) => chip.address === activeAddress)
  if (active !== undefined && !shown.includes(active)) shown.push(active)

  const hidden = chips.length - shown.length
  return {
    shown,
    hidden,
    expanded,
    toggleLabel: hidden > 0 ? `还有 ${String(hidden)} 个地址` : null,
  }
}
