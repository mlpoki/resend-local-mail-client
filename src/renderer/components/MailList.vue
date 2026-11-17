<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ADDRESS_CHIP_LIMIT as addressChipLimit,
  FOLDER_TABS,
  isTypingTarget,
  isUnread,
  moveFocus,
  receivedLabel,
  senderLabel,
  syncBadge,
  visibleChips,
} from './mail-list-format'
import { useMail, type AddressEntry, type MailRow } from '../stores/mail'
import { useSync } from '../stores/sync'
import type { MailFolder } from '../../shared/schemas/mail'

/**
 * The mail list (B-07 / B-08 / B-09 / B-12).
 *
 * Layout plus one timer: every "what does this say" decision lives in `mail-list-format.ts`
 * and every optimistic rule lives in the store, so this file is the part a test cannot
 * reach and therefore the part that should hold no logic.
 *
 * Three things it deliberately does *not* do:
 *
 *  - **It does not filter locally.** The query, the address and the folder all go to the main
 *    process, because `search_text` and the FTS index are the only complete record — a
 *    renderer-side `includes()` over the current page would find nothing on page two.
 *  - **It does not offer delete.** §5's `mail.softDelete` / `restore` / `emptyTrash` belong
 *    to the trash ticket; a row menu that could not empty the trash would be half a feature.
 *  - **It does not claim "no mail" while the list has not loaded.** That distinction is what
 *    `inbox-guide.ts` exists for, and this pane defers to the parent for it.
 */
const store = useMail()
const sync = useSync()

const emit = defineEmits<{
  (event: 'open', payload: { id: string }): void
}>()

/**
 * The search box is its own ref, not `store.query` directly.
 *
 * Typing must not fire one IPC read per keystroke: the query is debounced into the store.
 * `store.query` is still the source of truth for what is *applied*, so a filter reset from
 * outside is reflected here by the watcher below.
 */
const draft = ref(store.query.value)
const DEBOUNCE_MS = 250
let debounce: ReturnType<typeof setTimeout> | null = null

function applyQuery(): void {
  if (debounce !== null) clearTimeout(debounce)
  debounce = setTimeout(() => {
    debounce = null
    if (store.query.value === draft.value.trim()) return
    store.setQuery(draft.value)
    void store.refresh()
  }, DEBOUNCE_MS)
}

watch(
  () => store.query.value,
  (applied) => {
    // A reset from outside (a test, a filter clear) wins over whatever is in the box.
    if (applied !== draft.value.trim()) draft.value = applied
  },
)

onMounted(() => {
  // One call: `refresh()` re-reads the chips too, so doing both here would double the read.
  void store.refresh()
})

/**
 * Re-reads when the archive grows.
 *
 * The list is not pushed to: `sync.status` is a poll, and `App.vue` already carries the row
 * count in it. Watching that count is what makes mail that arrives while the window is open
 * appear without the user clicking anything — measured 2026-11-16 on the real archive, where
 * a fresh profile synced 34 mails while the first render had drawn 11 and the list then sat
 * still until reload.
 *
 * Only the *count* is watched, not the whole report: a `syncing` flip on every 10-second tick
 * would re-read the page four times a minute for no new rows.
 *
 * `total` is the filter's count and `mailCount` is the archive's, so they are compared rather
 * than equated — a filter that hides rows must not look like a stale page.
 *
 * **The address list is refreshed off the *page* read, not off this count.** It used to be
 * refreshed here too, keyed on `mailCount`, which does not change when an existing mail gains an
 * address (the sync runner rewrites a row's recipients on re-fetch, and the row count stays the
 * same). Measured 2026-11-17: `address.list` answered 24 while the chips rendered 23, steadily,
 * through every poll — the chips had simply never been told. `refresh()` re-reads both, so the
 * two facts cannot drift apart.
 */
watch(
  () => sync.report.value?.mailCount ?? null,
  (count) => {
    if (count === null) return
    if (count === store.rows.value.length && !store.hasMore.value) return
    void store.refresh()
  },
)

const now = ref(new Date())
/**
 * How often the relative labels are recomputed.
 *
 * The label only changes minute-to-minute, but a poll can also bring new mail, so the clock
 * is re-read on the same cadence the sync bar uses. Cheap: it re-renders labels, not rows.
 */
const CLOCK_MS = 30_000
let clock: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  clock = setInterval(() => {
    now.value = new Date()
  }, CLOCK_MS)
})

onBeforeUnmount(() => {
  if (clock !== null) clearInterval(clock)
  if (debounce !== null) clearTimeout(debounce)
})

function selectFolder(folder: MailFolder): void {
  if (store.folder.value === folder) return
  store.setFolder(folder)
  void store.refresh()
}

function selectAddress(entry: AddressEntry): void {
  // Clicking the active chip clears it: a filter you cannot unset is a trap.
  store.setAddress(store.address.value === entry.address ? null : entry.address)
  void store.refresh()
}

function clearAddress(): void {
  store.setAddress(null)
  void store.refresh()
}

/** Opens a mail and marks it read in the same gesture. */
function open(row: MailRow): void {
  emit('open', { id: row.id })
  if (!row.isRead) void store.setRead(row.id, true)
}

async function toggleStar(row: MailRow, event: Event): Promise<void> {
  event.stopPropagation()
  await store.setStarred(row.id, !row.isStarred)
}

async function toggleArchive(row: MailRow, event: Event): Promise<void> {
  event.stopPropagation()
  await store.setArchived(row.id, !row.isArchived)
}

const showingEmpty = computed(() => store.loaded.value && store.rows.value.length === 0)

/**
 * How many unread rows are on screen right now.
 *
 * Drives both the batch button's visibility and its label, so the button never says "mark 3
 * read" over a page whose three unread mails were just marked read by a click.
 */
const unreadOnScreen = computed(() => store.rows.value.filter((row) => !row.isRead).length)

/** Marks the visible page read through the store, which owns the partial-failure rules. */
async function markPageRead(): Promise<void> {
  await store.markPageRead()
}

/** The chip limit, exposed so the template can decide when to offer "收起". */
const ADDRESS_CHIP_LIMIT = addressChipLimit


/**
 * Which row the keyboard cursor is on, as an index into `store.rows`.
 *
 * An index rather than an id because the cursor is positional: when the list reloads after a
 * filter change the rows are different, and an id would either vanish or point at a row that
 * has moved. The watcher below resets it whenever the row set changes, so it never addresses a
 * row that is no longer there.
 */
const focusedIndex = ref<number | null>(null)

/**
 * The row that currently holds DOM focus, read straight from the document.
 *
 * **This exists because `focusedIndex` alone is not reliable at keydown time.** Setting focus
 * fires a `focus` event, but the handler that turns it into `focusedIndex` runs *after* the
 * current task — so a reader who clicks a row and immediately presses ↓ would have the key seen
 * with `focusedIndex === null`, and `moveFocus` would jump to the newest row instead of the next
 * one. Measured 2026-11-17: ArrowDown from row 0 landed on row 35 of 36.
 *
 * Reading the DOM is synchronous and cannot be stale, so it is the primary answer and
 * `focusedIndex` is the fallback for the case where focus sits on a row's *child* button (star,
 * archive) and we still want that row.
 */
function currentRowIndex(): number | null {
  const active = document.activeElement
  if (active instanceof Element) {
    const row = active.closest('[data-row-index]')
    if (row instanceof HTMLElement) {
      const parsed = Number.parseInt(row.dataset['rowIndex'] ?? '', 10)
      if (Number.isInteger(parsed) && parsed >= 0) return parsed
    }
  }
  return focusedIndex.value
}

/**
 * Chip collapsing (B-09).
 *
 * The store holds the whole list; how much of it to draw is the pane's business, so the flag
 * lives here. It resets whenever the address list itself changes, because a stale "expanded"
 * on a shorter list would be a toggle that reveals nothing.
 */
const chipsExpanded = ref(false)
const chipSlice = computed(() =>
  visibleChips(store.addresses.value, store.address.value, chipsExpanded.value),
)

/**
 * Keeps the cursor valid across a reload.
 *
 * Clamping rather than clearing: after `loadMore` the same index is still the same row, and
 * after a filter change landing on a nearby row beats losing the cursor entirely.
 */
watch(
  () => store.rows.value.length,
  (length) => {
    if (focusedIndex.value === null) return
    if (length === 0) focusedIndex.value = null
    else if (focusedIndex.value > length - 1) focusedIndex.value = length - 1
  },
)

/**
 * Arrow-key navigation over the rows.
 *
 * Handled on the list container rather than per row so the handler survives rows being
 * replaced by a reload, and so it can see the whole set when deciding whether to page.
 *
 * Three keys, and `Enter` is deliberately absent: the row's own button already handles it, and
 * a second handler would open the mail twice.
 */
function onListKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return

  // Let the browser keep the arrows when a text field has focus, or the search box would become
  // unusable for moving the caret. The predicate is tested on its own (`isTypingTarget`).
  const target = event.target
  if (target instanceof Element) {
    if (
      isTypingTarget({
        tagName: target.tagName,
        isContentEditable: (target as HTMLElement).isContentEditable === true,
        closest: (selector) => target.closest(selector),
      })
    ) {
      return
    }
  }

  event.preventDefault()

  const move = moveFocus(currentRowIndex(), event.key === 'ArrowDown' ? 'down' : 'up', store.rows.value.length)
  if (move.index === null) return

  focusedIndex.value = move.index
  focusRow(move.index)
  if (move.loadMore) void store.loadMore()
}

/** Moves real DOM focus to a row's main button, so Tab continues from there. */
function focusRow(index: number): void {
  const node = document.querySelector<HTMLElement>(`[data-row-index="${String(index)}"] .row-main`)
  node?.focus()
}

/** The keyboard cursor follows a row the user clicks, so the two never disagree. */
function onRowFocus(index: number): void {
  focusedIndex.value = index
}

</script>

<template>
  <section class="list-pane" aria-labelledby="mail-list-title">
    <header class="head">
      <h2 id="mail-list-title">邮件</h2>
      <span class="head-actions">
        <span class="counts" data-testid="mail-counts">
          <template v-if="store.loaded.value">{{ store.total.value }} 封</template>
          <template v-if="store.unreadTotal.value > 0">
            · <span class="unread-count" data-testid="unread-count">{{ store.unreadTotal.value }} 未读</span>
          </template>
        </span>
        <!--
          Batch read is scoped to what is on screen, not to the filter: marking 10 000 unseen
          mails because a header button was clicked would be a surprise with no undo.
        -->
        <button
          v-if="unreadOnScreen > 0"
          type="button"
          class="link"
          data-testid="mail-mark-page-read"
          @click="markPageRead"
        >
          把本页 {{ unreadOnScreen }} 封标为已读
        </button>
      </span>
    </header>

    <nav class="folders" aria-label="文件夹">
      <button
        v-for="tab in FOLDER_TABS"
        :key="tab.folder"
        type="button"
        class="folder"
        :data-active="store.folder.value === tab.folder"
        :data-testid="`folder-${tab.folder}`"
        @click="selectFolder(tab.folder)"
      >
        {{ tab.label }}
      </button>
    </nav>

    <!-- Address chips: B-09's entry point. The count comes from the archive, not from the
         current page, so a chip never under-reports. Collapsed past `ADDRESS_CHIP_LIMIT`
         because a catch-all archive grows one chip per prefix that ever received mail. -->
    <div v-if="store.addresses.value.length > 0" class="chips" data-testid="address-chips">
      <button
        v-for="entry in chipSlice.shown"
        :key="entry.address"
        type="button"
        class="chip"
        :data-active="store.address.value === entry.address"
        :data-testid="`address-chip-${entry.address}`"
        @click="selectAddress(entry)"
      >
        <span class="chip-address">{{ entry.address }}</span>
        <span class="chip-count">{{ entry.count }}</span>
      </button>
      <button
        v-if="chipSlice.toggleLabel !== null"
        type="button"
        class="chip toggle"
        data-testid="address-chips-toggle"
        @click="chipsExpanded = true"
      >
        {{ chipSlice.toggleLabel }}
      </button>
      <button
        v-else-if="chipsExpanded && store.addresses.value.length > ADDRESS_CHIP_LIMIT"
        type="button"
        class="chip toggle"
        data-testid="address-chips-collapse"
        @click="chipsExpanded = false"
      >
        收起
      </button>
      <button
        v-if="store.address.value !== null"
        type="button"
        class="chip clear"
        data-testid="address-clear"
        @click="clearAddress"
      >
        全部地址
      </button>
    </div>

    <div class="search">
      <!-- `type="search"` so the OS offers its own clear affordance; the debounce means a
           search fires once the typing settles rather than per keystroke. -->
      <input
        v-model="draft"
        type="search"
        class="search-input"
        placeholder="搜索主题与正文"
        aria-label="搜索主题与正文"
        data-testid="mail-search"
        @input="applyQuery"
      />
    </div>

    <!-- §8: a failed write rolls the row back and says why, chosen by code. -->
    <p v-if="store.actionError.value !== null" class="action-error" role="alert" data-testid="mail-action-error">
      {{ store.actionError.value }}
    </p>

    <!-- A failed *read* is separate from a failed write, and the rows are still shown. -->
    <p v-if="store.error.value !== null" class="read-error" role="status" data-testid="mail-read-error">
      列表没能刷新（{{ store.error.value.code }}），下面是上次读到的内容。
    </p>

    <!--
      Arrow keys are handled on the container so the handler survives a reload replacing every
      row, and so it can see the whole set when deciding whether to page. `tabindex="-1"` on the
      container itself is not needed: the rows' own buttons are focusable, and the filter chips
      keep their normal Tab order.
    -->
    <ol
      v-if="store.rows.value.length > 0"
      class="rows"
      data-testid="mail-rows"
      aria-label="邮件列表，用方向键移动"
      @keydown="onListKeydown"
    >
      <li
        v-for="(row, index) in store.rows.value"
        :key="row.id"
        class="row"
        :data-unread="isUnread(row)"
        :data-id="row.id"
        :data-focused="focusedIndex === index"
        :data-row-index="index"
        data-testid="mail-row"
      >
        <button type="button" class="row-main" @click="open(row)" @focus="onRowFocus(index)">
          <span class="row-from">{{ senderLabel(row.from) }}</span>
          <span class="row-subject">{{ row.subject }}</span>
          <span class="row-snippet">{{ row.snippet }}</span>
        </button>

        <span class="row-meta">
          <span v-if="syncBadge(row.syncStatus) !== null" class="badge" data-testid="mail-row-badge">
            {{ syncBadge(row.syncStatus) }}
          </span>
          <time class="row-time" :datetime="row.receivedAt">{{ receivedLabel(row.receivedAt, now) }}</time>
        </span>

        <span class="row-actions">
          <button
            type="button"
            class="icon"
            :aria-pressed="row.isStarred"
            :data-active="row.isStarred"
            :title="row.isStarred ? '取消星标' : '加星标'"
            :data-testid="`star-${row.id}`"
            @click="toggleStar(row, $event)"
          >
            ★
          </button>
          <button
            type="button"
            class="icon"
            :data-active="row.isArchived"
            :title="row.isArchived ? '取消归档' : '归档'"
            :data-testid="`archive-${row.id}`"
            @click="toggleArchive(row, $event)"
          >
            ⌸
          </button>
        </span>
      </li>
    </ol>

    <!-- Only after a successful read: "no mail" is a claim, and an unloaded list cannot make it. -->
    <div v-if="showingEmpty" class="empty" data-testid="mail-list-empty">
      <p class="empty-title">这里没有符合条件的邮件。</p>
      <p v-if="store.address.value !== null" class="empty-note">
        正在按 {{ store.address.value }} 筛选。
      </p>
      <p v-else-if="store.query.value.trim().length > 0" class="empty-note">
        没有找到包含「{{ store.query.value.trim() }}」的邮件。
      </p>
    </div>

    <div v-if="store.hasMore.value" class="more">
      <button type="button" class="action" :disabled="store.loadingMore.value" data-testid="mail-load-more" @click="store.loadMore()">
        {{ store.loadingMore.value ? '正在加载…' : '加载更多' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.list-pane {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 22px 24px;
}

.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
}

h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.counts {
  color: #5a6b8c;
  font-size: 12px;
}

.unread-count {
  color: #2f6b45;
  font-weight: 600;
}

.folders {
  display: flex;
  gap: 6px;
  margin-top: 14px;
  flex-wrap: wrap;
}

.folder {
  border: 1px solid #d8dfeb;
  border-radius: 999px;
  padding: 5px 14px;
  background: #ffffff;
  color: #5a6b8c;
  font-size: 12px;
  cursor: pointer;
}

.folder[data-active='true'] {
  border-color: #4c7ce0;
  background: #eef3ff;
  color: #2b4a91;
}

.chips {
  display: flex;
  gap: 6px;
  margin-top: 10px;
  flex-wrap: wrap;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid #e3e8f1;
  border-radius: 7px;
  padding: 4px 10px;
  background: #fbfcfe;
  color: #46536a;
  font-size: 12px;
  cursor: pointer;
}

.chip[data-active='true'] {
  border-color: #4c7ce0;
  background: #eef3ff;
  color: #2b4a91;
}

.chip-count {
  color: #7d889c;
  font-variant-numeric: tabular-nums;
}

.chip.clear {
  border-style: dashed;
}

/* The reveal/collapse control reads as a chip so it sits in the same row, but it is about the
   chips rather than one of them: dashed to say "not a filter". */
.chip.toggle {
  border-style: dashed;
  color: #4c7ce0;
}

.head-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex: none;
}

.link {
  border: 0;
  background: none;
  padding: 0;
  color: #4c7ce0;
  font-size: 12px;
  cursor: pointer;
}

.link:hover {
  text-decoration: underline;
}

/* Keyboard focus has to be visible on the row itself: the button inside is the focus target,
   and without this the arrow keys move focus invisibly. */
.row-main:focus-visible {
  outline: 2px solid #4c7ce0;
  outline-offset: -2px;
  border-radius: 6px;
}

/* The cursor row is also tinted, so "where the arrows will go" is readable even when the
   focus ring is on a child element. */
.row[data-focused='true'] {
  background: #f4f8ff;
}

.search {
  margin-top: 12px;
}

.search-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid #d8dfeb;
  border-radius: 8px;
  padding: 8px 11px;
  font-size: 13px;
  color: #1d2330;
}

.action-error,
.read-error {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12px;
}

.action-error {
  border: 1px solid #f0c2c2;
  background: #fdf2f2;
  color: #8a2f2f;
}

.read-error {
  border: 1px solid #f1d9a8;
  background: #fff8e8;
  color: #7a5a15;
}

.rows {
  list-style: none;
  margin: 14px 0 0;
  padding: 0;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  border-bottom: 1px solid #eef1f6;
}

.row:last-child {
  border-bottom: 0;
}

.row-main {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: 160px 1fr;
  grid-template-areas:
    'from subject'
    'snippet snippet';
  gap: 2px 12px;
  border: 0;
  background: none;
  padding: 11px 4px;
  text-align: left;
  cursor: pointer;
}

.row-from {
  grid-area: from;
  color: #46536a;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-subject {
  grid-area: subject;
  color: #1d2330;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-snippet {
  grid-area: snippet;
  color: #7d889c;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Unread is carried by weight and a dot, not by colour alone. */
.row[data-unread='true'] .row-from,
.row[data-unread='true'] .row-subject {
  font-weight: 600;
  color: #10131a;
}

.row-meta {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  color: #7d889c;
  font-size: 11px;
}

.badge {
  border: 1px solid #f1d9a8;
  border-radius: 5px;
  padding: 1px 6px;
  background: #fff8e8;
  color: #7a5a15;
}

.row-time {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.row-actions {
  flex: none;
  display: flex;
  gap: 2px;
}

.icon {
  border: 0;
  background: none;
  padding: 4px 6px;
  color: #c3cad8;
  font-size: 14px;
  cursor: pointer;
}

.icon[data-active='true'] {
  color: #d19a1a;
}

.empty {
  margin-top: 20px;
  padding: 32px 20px;
  border: 1px dashed #d8dfeb;
  border-radius: 10px;
  text-align: center;
}

.empty-title {
  margin: 0;
  font-size: 14px;
  color: #46536a;
}

.empty-note {
  margin: 8px 0 0;
  font-size: 12px;
  color: #7d889c;
}

.more {
  margin-top: 14px;
  text-align: center;
}

.action {
  border: 1px solid #d8dfeb;
  border-radius: 7px;
  padding: 6px 16px;
  background: #ffffff;
  color: #46536a;
  font-size: 12px;
  cursor: pointer;
}
</style>
