import { computed, ref } from 'vue'
import { IpcFailure, callIpc, describeCode, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { isUnread } from '../components/mail-list-format'
import type { AppErrorCode } from '../../shared/errors'
import type { MailFolder } from '../../shared/schemas/mail'
import type { AddressSummary, MailListPage, MailListRow } from '../../shared/schemas/mail-types'

/**
 * The list, its filters and its flags (B-07 / B-08 / B-09 / B-12).
 *
 * One module-level instance, like the credential, domain and sync stores: the address chips,
 * the search box and the rows are three views of one query, and two copies would let them
 * disagree about what the user is looking at.
 *
 * ## The optimistic update, and why the rollback is the interesting half
 *
 * B-12 requires 已读 / 星标 / 归档 to take effect immediately and roll back on failure. So
 * {@link setStarred} applies the new value to the row *before* the write is sent, and on
 * failure puts back **the value the row had**, not `false`. The difference is the whole bug:
 * a mail that was already starred and whose unstar failed would, on a naive rollback, come
 * back unstarred — indistinguishable from success, and wrong.
 *
 * Two rules fall out of that and are stated where they are implemented:
 *
 *  - **Archiving removes the row from `inbox`, and only from `inbox`.** `starred` spans
 *    archived mail, so removing it there would make a starred mail vanish when the user
 *    archived it. The view decides, not the flag.
 *  - **A row that is no longer in the list is ignored, not written.** A click on a row a
 *    poll already removed is stale; sending the write would change a mail the user cannot
 *    see, and there would be no row to roll back onto.
 *
 * ## What is *not* optimistic
 *
 * The page read. A failed read keeps the last good rows and surfaces the code separately:
 * blanking the list would be an assertion that the archive is empty, which is the same lie
 * `inbox-guide.ts` exists to prevent.
 */

/**
 * The row, page and address shapes come from `shared/`, not from a local copy: they are §5's
 * contract, the main process returns them, and a second declaration here would be a second
 * thing to keep in step. Aliased to the names this store uses.
 */
export type MailRow = MailListRow
export type AddressEntry = AddressSummary
type PageData = MailListPage

export const MAIL_PAGE_SIZES = [10, 20, 50, 100] as const
export type MailPageSize = (typeof MAIL_PAGE_SIZES)[number]
const DEFAULT_PAGE_SIZE: MailPageSize = 20
const PAGE_SIZE_STORAGE_KEY = 'mailPageSize'

function isValidPageSize(value: unknown): value is MailPageSize {
  return typeof value === 'number' && (MAIL_PAGE_SIZES as readonly number[]).includes(value)
}

function readSavedPageSize(): MailPageSize {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PAGE_SIZE
    const raw = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY))
    return isValidPageSize(raw) ? raw : DEFAULT_PAGE_SIZE
  } catch {
    return DEFAULT_PAGE_SIZE
  }
}

function savePageSize(size: MailPageSize): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(size))
    }
  } catch {
    // Ignore storage unavailability in sandboxed environments.
  }
}

/** The outcome of a write, so a component can react without catching. */
export type FlagOutcome = { ok: true } | { ok: false; code: AppErrorCode }

const folder = ref<MailFolder>('inbox')
const address = ref<string | null>(null)
const query = ref('')
const rows = ref<MailRow[]>([])
const addresses = ref<AddressEntry[]>([])
const total = ref(0)
const unreadTotal = ref(0)
const nextCursor = ref<string | null>(null)
const pageSize = ref<MailPageSize>(readSavedPageSize())
const pageIndex = ref(1)
const pageCursors = ref<(string | null)[]>([null])
const loading = ref(false)
const loadingMore = ref(false)
/** True once a page has been read, so "empty" can be told apart from "not loaded". */
const loaded = ref(false)
/** The last read failure, kept apart from `actionError` so the two do not overwrite. */
const error = ref<{ code: AppErrorCode; message: string } | null>(null)
/** Copy for the last failed write, already mapped to §8's phrasing. */
const actionError = ref<string | null>(null)

/** Whether another page exists *for the current filter*. */
const hasMore = computed(() => nextCursor.value !== null)
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)))
const hasPrevPage = computed(() => pageIndex.value > 1)
const hasNextPage = computed(() => nextCursor.value !== null)

/** The request for the current filter, with blanks omitted rather than sent empty. */
function filterInput(): { folder: MailFolder; limit: MailPageSize; address?: string; query?: string } {
  const trimmedAddress = address.value?.trim() ?? ''
  const trimmedQuery = query.value.trim()
  return {
    folder: folder.value,
    limit: pageSize.value,
    ...(trimmedAddress.length > 0 ? { address: trimmedAddress } : {}),
    ...(trimmedQuery.length > 0 ? { query: trimmedQuery } : {}),
  }
}

function resetPagination(): void {
  pageIndex.value = 1
  pageCursors.value = [null]
  nextCursor.value = null
}

/**
 * Reads the first page for the current filter, replacing whatever is shown.
 *
 * `nextCursor` is cleared on entry so a filter change cannot resume at a position minted for
 * the previous view — the main process refuses such a cursor with `INVALID_ARGUMENT`, so
 * carrying it across would show the user an error instead of their mail.
 *
 * **The address chips are re-read in the same call.** They are a second view of the same
 * archive, and refreshing them on a different signal lets the two disagree: measured 2026-11-17,
 * a mail whose recipients were rewritten by a re-sync kept the row count identical, so the
 * count-keyed refresh never fired and the chips sat one behind `address.list` indefinitely.
 * Tying them to the page read means "the list is current" and "the chips are current" are the
 * same statement.
 */
async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  loading.value = true
  resetPagination()
  try {
    const page = await callIpc<PageData>(() => bridge().mail.list(filterInput()))
    rows.value = page.rows
    total.value = page.total
    unreadTotal.value = page.unreadTotal
    nextCursor.value = page.nextCursor
    if (page.nextCursor !== null) {
      pageCursors.value = [null, page.nextCursor]
    }
    loaded.value = true
    error.value = null
  } catch (failure) {
    error.value = toError(failure)
    // Rows are deliberately kept: a failed read says nothing about what the archive holds.
  } finally {
    loading.value = false
  }

  // Independent of the page's success: a failed page read still leaves the chip list worth
  // refreshing, and a failed chip read must not blank a good page.
  await refreshAddresses()
}

async function fetchPageAt(targetIndex: number, cursor: string | null): Promise<boolean> {
  if (!window.api || loading.value || loadingMore.value) return false
  loading.value = true
  try {
    const input = cursor === null ? filterInput() : { ...filterInput(), cursor }
    const page = await callIpc<PageData>(() => bridge().mail.list(input))
    rows.value = page.rows
    total.value = page.total
    unreadTotal.value = page.unreadTotal
    nextCursor.value = page.nextCursor
    pageIndex.value = targetIndex
    const nextStack = pageCursors.value.slice(0, targetIndex)
    if (page.nextCursor !== null) {
      nextStack[targetIndex] = page.nextCursor
    }
    pageCursors.value = nextStack
    loaded.value = true
    error.value = null
    return true
  } catch (failure) {
    error.value = toError(failure)
    return false
  } finally {
    loading.value = false
  }
}

async function nextPage(): Promise<void> {
  const cursor = nextCursor.value
  if (cursor === null) return
  await fetchPageAt(pageIndex.value + 1, cursor)
}

async function prevPage(): Promise<void> {
  if (pageIndex.value <= 1) return
  const targetIndex = pageIndex.value - 1
  const cursor = pageCursors.value[targetIndex - 1] ?? null
  await fetchPageAt(targetIndex, cursor)
}

async function firstPage(): Promise<void> {
  if (pageIndex.value <= 1) return
  await fetchPageAt(1, null)
}

function setPageSize(size: MailPageSize): Promise<void> {
  const normalized = isValidPageSize(size) ? size : DEFAULT_PAGE_SIZE
  pageSize.value = normalized
  savePageSize(normalized)
  resetPagination()
  return refresh()
}

/** Appends the next page. A no-op before the first page, or when there is no next page. */
async function loadMore(): Promise<void> {
  const cursor = nextCursor.value
  if (!window.api || cursor === null || loadingMore.value) return
  loadingMore.value = true
  try {
    const page = await callIpc<PageData>(() =>
      bridge().mail.list({ ...filterInput(), cursor }),
    )
    // Append rather than replace: this is a continuation, and replacing would make the list
    // jump back to the top under the user's scroll position.
    rows.value = [...rows.value, ...page.rows]
    total.value = page.total
    unreadTotal.value = page.unreadTotal
    nextCursor.value = page.nextCursor
    error.value = null
  } catch (failure) {
    error.value = toError(failure)
  } finally {
    loadingMore.value = false
  }
}

/**
 * Whether a row belongs to the folder currently being viewed.
 *
 * The store needs this to undo an optimistic removal correctly, and to decide which optimistic
 * changes even *remove* a row: un-starring while looking at `starred` should make the row
 * disappear, exactly as starring it while looking at `inbox` keeps it in place.
 *
 * Kept as a predicate over a row rather than as a per-action boolean because the three flags
 * interact: a mail can be unarchived out of the `archived` view *and* leave `starred` in the
 * same click if it was never starred. One predicate answers all of it.
 *
 * `trash` is deliberately not modelled: this store never sets `deleted_at` (§6.5's channels own
 * it), so no optimistic update can move a row into or out of the trash.
 */
function belongsToFolder(row: MailRow, current: MailFolder): boolean {
  switch (current) {
    case 'inbox':
      return !row.isArchived
    case 'unread':
      return !row.isRead
    case 'archived':
      return row.isArchived
    case 'starred':
      return row.isStarred
    case 'trash':
      return false
  }
}

/**
 * The one write path, so all three flags share the optimistic shape exactly.
 *
 * `patch` is what the row should read while the write is in flight. Everything else follows
 * from it: whether the row is still in this view, and what the two counts become.
 *
 * **The counts are adjusted from the row's own before/after, not from one flag's direction.**
 * An earlier version did `if (patch.isRead === true && !previous.isRead) unreadTotal -= 1`,
 * which the review caught being wrong three ways: archiving an *unread* mail out of the inbox
 * left the unread count untouched, and marking a mail unread never put it back. The fix is to
 * ask two questions of the (before, after) pair — did the row leave this view, and did its
 * unread weight change — and to move each count by the answer. Both numbers describe the whole
 * filter, not the loaded pages, so they are moved relatively rather than recounted from `rows`.
 */
async function writeFlag(
  id: string,
  patch: Partial<Pick<MailRow, 'isRead' | 'isStarred' | 'isArchived'>>,
): Promise<FlagOutcome> {
  if (!window.api) return { ok: false, code: 'UNKNOWN_ERROR' }

  const index = rows.value.findIndex((row) => row.id === id)
  const previous = rows.value[index]
  // A row a poll already removed: the write would change mail the user cannot see, and there
  // would be nothing to roll back onto.
  if (previous === undefined) return { ok: true }

  const snapshot = { rows: rows.value, total: total.value, unread: unreadTotal.value }
  actionError.value = null

  const optimistic: MailRow = { ...previous, ...patch }
  const stays = belongsToFolder(optimistic, folder.value)
  const nextRows = [...rows.value]
  if (stays) nextRows[index] = optimistic
  else nextRows.splice(index, 1)

  // Everything below is expressed as a delta from the before/after pair, so no branch can
  // forget one of the four combinations.
  const previousUnreadWeight = isUnread(previous) ? 1 : 0
  const nextUnreadWeight = stays && isUnread(optimistic) ? 1 : 0
  rows.value = nextRows
  total.value = Math.max(0, snapshot.total - (stays ? 0 : 1))
  unreadTotal.value = Math.max(0, snapshot.unread - (previousUnreadWeight - nextUnreadWeight))

  try {
    await callIpc<unknown>(() => bridge().mail.setFlags({ id, ...patch }))
    return { ok: true }
  } catch (failure) {
    // Roll back to what the store *was*: the rows, and both counts. Not `false`, not "flip it
    // again" — the difference only shows on a mail that was already in the target state, which
    // is exactly the case a naive rollback gets wrong.
    rows.value = snapshot.rows
    total.value = snapshot.total
    unreadTotal.value = snapshot.unread

    const code = failure instanceof IpcFailure ? failure.code : 'UNKNOWN_ERROR'
    // §8 gives each code its own copy; `DATABASE_ERROR` points at the log path, which is the
    // only actionable part of that message.
    actionError.value =
      failure instanceof IpcFailure ? describeCode(failure.code) : describeFailure(failure)
    return { ok: false, code }
  }
}

/** Marks one mail read (or unread, which the same row toggle uses). */
function setRead(id: string, isRead: boolean): Promise<FlagOutcome> {
  return writeFlag(id, { isRead })
}

/** Stars or unstars one mail. */
function setStarred(id: string, isStarred: boolean): Promise<FlagOutcome> {
  return writeFlag(id, { isStarred })
}

/**
 * Archives or unarchives one mail.
 *
 * Which view the row belongs to afterwards is `belongsToFolder`'s answer, not this function's:
 * unarchiving while the `archived` tab is open removes the row there, and archiving while
 * `inbox` is open removes it here. An earlier version hard-coded "only `inbox` loses rows",
 * which left a stale unarchived row sitting in the archive.
 */
function setArchived(id: string, isArchived: boolean): Promise<FlagOutcome> {
  return writeFlag(id, { isArchived })
}

/** Moves one mail to trash (`deleted_at`), updating the visible list optimistically. */
async function softDelete(id: string): Promise<FlagOutcome> {
  if (!window.api) return { ok: false, code: 'UNKNOWN_ERROR' }

  const index = rows.value.findIndex((row) => row.id === id)
  const previous = index === -1 ? undefined : rows.value[index]
  const snapshot = { rows: rows.value, total: total.value, unread: unreadTotal.value }
  actionError.value = null

  if (previous !== undefined && folder.value !== 'trash') {
    const nextRows = [...rows.value]
    nextRows.splice(index, 1)
    rows.value = nextRows
    total.value = Math.max(0, snapshot.total - 1)
    if (isUnread(previous)) {
      unreadTotal.value = Math.max(0, snapshot.unread - 1)
    }
  }

  try {
    await callIpc<unknown>(() => bridge().mail.softDelete({ id }))
    void refreshAddresses()
    return { ok: true }
  } catch (failure) {
    rows.value = snapshot.rows
    total.value = snapshot.total
    unreadTotal.value = snapshot.unread
    const code = failure instanceof IpcFailure ? failure.code : 'UNKNOWN_ERROR'
    actionError.value =
      failure instanceof IpcFailure ? describeCode(failure.code) : describeFailure(failure)
    return { ok: false, code }
  }
}

/** Restores one mail from trash (`deleted_at = NULL`). */
async function restore(id: string): Promise<FlagOutcome> {
  if (!window.api) return { ok: false, code: 'UNKNOWN_ERROR' }

  const index = rows.value.findIndex((row) => row.id === id)
  const previous = index === -1 ? undefined : rows.value[index]
  const snapshot = { rows: rows.value, total: total.value, unread: unreadTotal.value }
  actionError.value = null

  if (previous !== undefined && folder.value === 'trash') {
    const nextRows = [...rows.value]
    nextRows.splice(index, 1)
    rows.value = nextRows
    total.value = Math.max(0, snapshot.total - 1)
    if (isUnread(previous)) {
      unreadTotal.value = Math.max(0, snapshot.unread - 1)
    }
  }

  try {
    await callIpc<unknown>(() => bridge().mail.restore({ id }))
    void refreshAddresses()
    return { ok: true }
  } catch (failure) {
    rows.value = snapshot.rows
    total.value = snapshot.total
    unreadTotal.value = snapshot.unread
    const code = failure instanceof IpcFailure ? failure.code : 'UNKNOWN_ERROR'
    actionError.value =
      failure instanceof IpcFailure ? describeCode(failure.code) : describeFailure(failure)
    return { ok: false, code }
  }
}

/** Permanently removes all trashed mails and refreshes the trash view. */
async function emptyTrash(): Promise<{ ok: boolean; deletedCount: number }> {
  if (!window.api) return { ok: false, deletedCount: 0 }
  actionError.value = null
  try {
    const result = await callIpc<{ deletedCount: number }>(() => bridge().mail.emptyTrash())
    if (folder.value === 'trash') {
      await refresh()
    } else {
      await refreshAddresses()
    }
    return { ok: true, deletedCount: result.deletedCount }
  } catch (failure) {
    actionError.value =
      failure instanceof IpcFailure ? describeCode(failure.code) : describeFailure(failure)
    return { ok: false, deletedCount: 0 }
  }
}

/** Updates pin/hide preference for a landing address and refreshes both mail & addresses. */
async function setAddressPreference(
  targetAddress: string,
  patch: { pinned?: boolean; hidden?: boolean },
): Promise<FlagOutcome> {
  if (!window.api) return { ok: false, code: 'UNKNOWN_ERROR' }
  actionError.value = null
  try {
    await callIpc<unknown>(() => bridge().address.setPreference({ address: targetAddress, ...patch }))
    if (patch.hidden === true && address.value === targetAddress) {
      setAddress(null)
    }
    await refresh()
    return { ok: true }
  } catch (failure) {
    const code = failure instanceof IpcFailure ? failure.code : 'UNKNOWN_ERROR'
    actionError.value =
      failure instanceof IpcFailure ? describeCode(failure.code) : describeFailure(failure)
    return { ok: false, code }
  }
}

/** Reads the address chips. Keeps the last good list on failure, for the same reason. */
async function refreshAddresses(): Promise<void> {
  if (!window.api) return
  try {
    addresses.value = await callIpc<AddressEntry[]>(() => bridge().address.list())
  } catch {
    // Deliberately quiet: the chips are a filter aid, and a banner for "could not list
    // addresses" would sit next to a list that is working.
  }
}

function setFolder(next: MailFolder): void {
  folder.value = next
  resetPagination()
}

/** `null` clears the address filter. */
function setAddress(next: string | null): void {
  address.value = next
  resetPagination()
}

function setQuery(next: string): void {
  query.value = next
  resetPagination()
}

/** What a bulk mark did, so the button can report a partial result honestly. */
export interface BulkOutcome {
  ok: boolean
  /** Rows whose write succeeded. */
  marked: number
  /** Rows whose write failed and were rolled back. */
  failed: number
}

/**
 * Marks every unread row *on screen* read (B-12's batch case).
 *
 * "On screen", not "everything matching the filter": a page is what the user can see, and
 * marking 10 000 unseen mails because a header button was clicked would be a destructive-looking
 * surprise with no undo. `total` may exceed the loaded rows, and that is the right boundary.
 *
 * ## Why this does not reuse `writeFlag`
 *
 * A partial failure has a different right answer here. For one row, any failure rolls it back —
 * there is nothing else to preserve. For a page, rolling everything back because one write
 * failed would *un-read* mail the archive really did mark, so the page would disagree with the
 * database until a reload. Instead each row is written independently, successes stay, failures
 * revert, and the outcome says how many of each.
 *
 * Rows are written one at a time rather than in parallel: each `mail.setFlags` is a separate
 * audited write on one connection, and firing 50 at once would contend on the same writer for
 * no gain.
 */
async function markPageRead(): Promise<BulkOutcome> {
  if (!window.api) return { ok: false, marked: 0, failed: 0 }

  const targets = rows.value.filter((row) => !row.isRead)
  if (targets.length === 0) return { ok: true, marked: 0, failed: 0 }

  actionError.value = null
  let marked = 0
  let failed = 0
  let firstFailure: unknown = null

  for (const target of targets) {
    const index = rows.value.findIndex((row) => row.id === target.id)
    if (index === -1) continue

    const previous = rows.value[index]
    if (previous === undefined) continue

    // Optimistic per row, so the list fills in as the writes land rather than after all of them.
    const optimistic = [...rows.value]
    optimistic[index] = { ...previous, isRead: true }
    rows.value = optimistic
    unreadTotal.value = Math.max(0, unreadTotal.value - 1)

    try {
      await callIpc<unknown>(() => bridge().mail.setFlags({ id: target.id, isRead: true }))
      marked += 1
    } catch (failure) {
      failed += 1
      if (firstFailure === null) firstFailure = failure

      // Roll back this row only, and restore its unread weight with it.
      const current = rows.value.findIndex((row) => row.id === target.id)
      if (current !== -1) {
        const restored = [...rows.value]
        restored[current] = previous
        rows.value = restored
        if (!previous.isRead) unreadTotal.value += 1
      }
    }
  }

  if (failed > 0) {
    actionError.value =
      firstFailure instanceof IpcFailure
        ? describeCode(firstFailure.code)
        : describeFailure(firstFailure)
  }

  return { ok: failed === 0, marked, failed }
}

function toError(failure: unknown): { code: AppErrorCode; message: string } {
  if (failure instanceof IpcFailure) return { code: failure.code, message: failure.message }
  return {
    code: 'UNKNOWN_ERROR',
    message: failure instanceof Error ? failure.message : String(failure),
  }
}

export interface MailState {
  readonly folder: Readonly<typeof folder>
  readonly address: Readonly<typeof address>
  readonly query: Readonly<typeof query>
  readonly rows: Readonly<typeof rows>
  readonly addresses: Readonly<typeof addresses>
  readonly total: Readonly<typeof total>
  readonly unreadTotal: Readonly<typeof unreadTotal>
  readonly pageSize: Readonly<typeof pageSize>
  readonly pageIndex: Readonly<typeof pageIndex>
  readonly pageCount: Readonly<typeof pageCount>
  readonly hasPrevPage: Readonly<typeof hasPrevPage>
  readonly hasNextPage: Readonly<typeof hasNextPage>
  readonly loading: Readonly<typeof loading>
  readonly loadingMore: Readonly<typeof loadingMore>
  readonly loaded: Readonly<typeof loaded>
  readonly hasMore: Readonly<typeof hasMore>
  readonly error: Readonly<typeof error>
  readonly actionError: Readonly<typeof actionError>
  refresh(): Promise<void>
  loadMore(): Promise<void>
  nextPage(): Promise<void>
  prevPage(): Promise<void>
  firstPage(): Promise<void>
  setPageSize(size: MailPageSize): Promise<void>
  refreshAddresses(): Promise<void>
  setFolder(next: MailFolder): void
  setAddress(next: string | null): void
  setQuery(next: string): void
  setRead(id: string, isRead: boolean): Promise<FlagOutcome>
  setStarred(id: string, isStarred: boolean): Promise<FlagOutcome>
  setArchived(id: string, isArchived: boolean): Promise<FlagOutcome>
  softDelete(id: string): Promise<FlagOutcome>
  restore(id: string): Promise<FlagOutcome>
  emptyTrash(): Promise<{ ok: boolean; deletedCount: number }>
  setAddressPreference(
    targetAddress: string,
    patch: { pinned?: boolean; hidden?: boolean },
  ): Promise<FlagOutcome>
  markPageRead(): Promise<BulkOutcome>
}

const state: MailState = {
  folder,
  address,
  query,
  rows,
  addresses,
  total,
  unreadTotal,
  pageSize,
  pageIndex,
  pageCount,
  hasPrevPage,
  hasNextPage,
  loading,
  loadingMore,
  loaded,
  hasMore,
  error,
  actionError,
  refresh,
  loadMore,
  nextPage,
  prevPage,
  firstPage,
  setPageSize,
  refreshAddresses,
  setFolder,
  setAddress,
  setQuery,
  setRead,
  setStarred,
  setArchived,
  softDelete,
  restore,
  emptyTrash,
  setAddressPreference,
  markPageRead,
}

export function useMail(): MailState {
  return state
}

/** Drops all list state; a test that asserts a clean slate needs this. */
export function resetMailStore(): void {
  folder.value = 'inbox'
  address.value = null
  query.value = ''
  rows.value = []
  addresses.value = []
  total.value = 0
  unreadTotal.value = 0
  pageSize.value = DEFAULT_PAGE_SIZE
  resetPagination()
  loading.value = false
  loadingMore.value = false
  loaded.value = false
  error.value = null
  actionError.value = null
}
