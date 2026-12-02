/**
 * The list and address-filter contract, shared by the main process, the preload bridge and
 * the renderer.
 *
 * `docs/v1-scope.md` §3 assigns `shared/` the "IPC 契约类型" and the "领域类型"; §5 fixes the
 * *shapes* of `mail.list` / `address.list` but spells them loosely (`{ rows, nextCursor }`,
 * `{ address, count, lastReceivedAt }[]`). Those two loose spellings are the whole reason
 * this file exists: without it the query returns one hand-written type, the store declares
 * another, and the two drift into agreement only by luck.
 *
 * Precedent is `domain-types.ts`, which does the same job for `Domain`.
 *
 * **What is deliberately absent.** No body fields. A list row is not a detail: `mail.get`
 * (ticket 10) owns the bodies, and shipping 200 of them across the bridge to render two
 * lines would be the largest unnecessary copy in the app.
 */

/** The three `sync_status` values §4's CHECK allows, as one named type. */
export const MAIL_SYNC_STATUSES = ['complete', 'partial', 'failed'] as const

export type MailSyncStatus = (typeof MAIL_SYNC_STATUSES)[number]

/**
 * One row of `mail.list`.
 *
 * Field names are camelCase while the columns are snake_case: the bridge speaks the
 * renderer's vocabulary, and the mapping is `mail.query.ts`'s job, done once.
 */
export interface MailListRow {
  id: string
  /** As stored: the sender's own casing, possibly `Name <addr>`. */
  from: string
  subject: string
  /** A bounded, tag-free extract around the match, or the opening of the body. */
  snippet: string
  receivedAt: string
  isRead: boolean
  isStarred: boolean
  isArchived: boolean
  syncStatus: MailSyncStatus
}

/**
 * The `mail.list` answer.
 *
 * `total` and `unreadTotal` go beyond §5's `{ rows, nextCursor }`, and that is a deliberate,
 * documented extension rather than drift:
 *
 *  - `total` is what makes "12 封 · 3 未读" a fact instead of a guess from the page length,
 *    and it is what lets the list say "nothing matches *this filter*" without claiming the
 *    archive is empty — the distinction `inbox-guide.ts` exists to protect.
 *  - `unreadTotal` is the same number `sync.status` already reports for the unfiltered view;
 *    under a filter it must be recomputed or the badge would describe a different list.
 *
 * Both are counts *for the current filter*, not for the table. Adding fields to a response is
 * not a contract break for a client that reads by name, which is the same reasoning
 * `sync.run` records for its extras.
 */
export interface MailListPage {
  rows: MailListRow[]
  /** The token for the next page, or `null` when this is the last one. */
  nextCursor: string | null
  /** Rows matching the current filter, ignoring the cursor and the page size. */
  total: number
  /** Unread rows matching the current filter. */
  unreadTotal: number
}

/** One entry of `address.list`, exactly §5's `{ address, count, lastReceivedAt }`. */
export interface AddressSummary {
  /**
   * The grouping key: `email_recipients.address`, lower-cased (B-03 normalises on the way in).
   *
   * §4 says addresses are stored lower-cased and "展示时用原始地址". The original casing is
   * not recoverable here, and that is a known limitation rather than an oversight: the ingest
   * lower-cases before the row exists, so the chip can only show the key it grouped on. A
   * mail's `to` header still carries the sender's spelling in the detail view.
   */
  address: string
  /** Live mail received at this address. One mail counts once, whatever its `kind`s. */
  count: number
  /** ISO timestamp of the newest live mail, or `null` if only deleted mail exists. */
  lastReceivedAt: string | null
  /** ISO timestamp when this address was pinned; omitted when unpinned. */
  pinnedAt?: string | null
  /** True when the user hid this address; omitted when visible. */
  hidden?: boolean
}
