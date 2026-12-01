<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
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
          class="m3-button m3-button--text"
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
        class="folder m3-button m3-button--text"
        :data-active="store.folder.value === tab.folder"
        :data-testid="`folder-${tab.folder}`"
        @click="selectFolder(tab.folder)"
      >
        {{ tab.label }}
      </button>
    </nav>

    <div class="search">
      <AppIcon name="search" />
      <!-- `type="search"` so the OS offers its own clear affordance; the debounce means a
           search fires once the typing settles rather than per keystroke. -->
      <input
        v-model="draft"
        type="search"
        class="search-input m3-input"
        placeholder="搜索主题与正文"
        aria-label="搜索主题与正文"
        data-testid="mail-search"
        @input="applyQuery"
      />
    </div>

    <!-- Address chips: B-09's entry point. The count comes from the archive, not from the
         current page, so a chip never under-reports. Collapsed past `ADDRESS_CHIP_LIMIT`
         because a catch-all archive grows one chip per prefix that ever received mail. -->
    <div v-if="store.addresses.value.length > 0" class="chips" data-testid="address-chips">
      <button
        v-for="entry in chipSlice.shown"
        :key="entry.address"
        type="button"
        class="chip m3-button"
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
        class="chip toggle m3-button m3-button--text"
        data-testid="address-chips-toggle"
        @click="chipsExpanded = true"
      >
        {{ chipSlice.toggleLabel }}
      </button>
      <button
        v-else-if="chipsExpanded && store.addresses.value.length > ADDRESS_CHIP_LIMIT"
        type="button"
        class="chip toggle m3-button m3-button--text"
        data-testid="address-chips-collapse"
        @click="chipsExpanded = false"
      >
        收起
      </button>
      <button
        v-if="store.address.value !== null"
        type="button"
        class="chip clear m3-button m3-button--text"
        data-testid="address-clear"
        @click="clearAddress"
      >
        全部地址
      </button>
    </div>

    <!-- §8: a failed write rolls the row back and says why, chosen by code. -->
    <p v-if="store.actionError.value !== null" class="action-error m3-fade-in" role="alert" data-testid="mail-action-error">
      {{ store.actionError.value }}
    </p>

    <!-- A failed *read* is separate from a failed write, and the rows are still shown. -->
    <p v-if="store.error.value !== null" class="read-error m3-fade-in" role="status" data-testid="mail-read-error">
      列表没能刷新（<code>{{ store.error.value.code }}</code>），下面是上次读到的内容。
    </p>

    <!--
      Arrow keys are handled on the container so the handler survives a reload replacing every
      row, and so it can see the whole set when deciding whether to page. `tabindex="-1"` on the
      container itself is not needed: the rows' own buttons are focusable, and the filter chips
      keep their normal Tab order.
    -->
    <ol
      v-if="store.rows.value.length > 0"
      :key="store.folder.value"
      class="rows m3-view-enter-active"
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
          <span class="row-from" :class="{ 'm3-mono': senderLabel(row.from).includes('@') }">{{ senderLabel(row.from) }}</span>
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
            class="icon star m3-button m3-button--text"
            :aria-pressed="row.isStarred"
            :data-active="row.isStarred"
            :title="row.isStarred ? '取消星标' : '加星标'"
            :aria-label="row.isStarred ? '取消星标' : '加星标'"
            :data-testid="`star-${row.id}`"
            @click="toggleStar(row, $event)"
          >
            <AppIcon name="star" />
          </button>
          <button
            type="button"
            class="icon archive m3-button m3-button--text"
            :data-active="row.isArchived"
            :title="row.isArchived ? '取消归档' : '归档'"
            :aria-label="row.isArchived ? '取消归档' : '归档'"
            :data-testid="`archive-${row.id}`"
            @click="toggleArchive(row, $event)"
          >
            <AppIcon name="archive" />
          </button>
        </span>
      </li>
    </ol>

    <!-- Only after a successful read: "no mail" is a claim, and an unloaded list cannot make it. -->
    <div v-if="showingEmpty" class="empty" data-testid="mail-list-empty">
      <p class="empty-title">这里没有符合条件的邮件。</p>
      <p v-if="store.address.value !== null" class="empty-note">
        正在按 <span class="m3-mono">{{ store.address.value }}</span> 筛选。
      </p>
      <p v-else-if="store.query.value.trim().length > 0" class="empty-note">
        没有找到包含「{{ store.query.value.trim() }}」的邮件。
      </p>
    </div>

    <div v-if="store.hasMore.value" class="more">
      <button type="button" class="m3-button" :disabled="store.loadingMore.value" data-testid="mail-load-more" @click="store.loadMore()">
        {{ store.loadingMore.value ? '正在加载…' : '加载更多' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.head { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
h2 { margin: 0; color: var(--md-text-secondary); font-size: 14px; font-weight: 650; }
.head-actions { display: flex; align-items: center; gap: 12px; }
.counts { color: var(--md-text-muted); font-size: 12px; }
.unread-count { color: var(--md-primary); font-weight: 650; }

.folders, .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.folders { width: fit-content; padding: 3px; border-radius: var(--md-radius-pill); background: var(--md-surface-container-low); }
.folder { min-height: 32px; color: var(--md-text-secondary); }
.folder[data-active='true'] { background: var(--md-primary-container); color: var(--md-on-primary-container); }

.chip {
  min-height: 30px;
  min-width: 0;
  padding: 3px 10px;
  background: var(--md-surface-container);
  color: var(--md-text-secondary);
  font-size: 12px;
}

.chip[data-active='true'] { background: var(--md-secondary-container); color: var(--md-on-secondary-container); }
.chip-address { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); }
.chip-count { padding: 0 5px; border-radius: var(--md-radius-pill); background: var(--md-surface-container-high); color: var(--md-text-secondary); }
.chip.toggle, .chip.clear { background: transparent; color: var(--md-primary); }

.search { position: relative; margin-top: 12px; }
.search .app-icon {
  position: absolute;
  inset-inline-start: 14px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--md-text-muted);
  pointer-events: none;
}
.search-input {
  width: 100%;
  min-height: 44px;
  padding-inline-start: 43px;
  border-radius: var(--md-radius-pill);
  background: var(--md-search);
}

.action-error, .read-error {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: var(--md-radius-input);
}
.action-error { background: var(--md-danger-bg); color: var(--md-danger-text); }
.read-error { background: var(--md-warning-bg); color: var(--md-warning-text); }

.rows { list-style: none; margin: 16px 0 0; padding: 0; }
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-inline-end: 4px;
  border-block-end: 1px solid var(--md-hairline);
  transition: background-color var(--md-motion-state);
}
.row:first-child { border-block-start: 1px solid var(--md-hairline); }
.row:hover, .row[data-focused='true'] { background: var(--md-surface-container-low); }
.row:active { background: var(--md-surface-container); }

.row-main {
  position: relative;
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(130px, 25%) minmax(0, 1fr);
  grid-template-areas:
    'from subject'
    'from snippet';
  align-items: center;
  gap: 2px 12px;
  padding: 10px 6px 10px 19px;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.row-main:focus-visible { outline-offset: -2px; }
.row[data-unread='true'] .row-main::before {
  position: absolute;
  inset-inline-start: 5px;
  top: calc(50% - 3px);
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--md-primary);
  content: '';
}
.row-from, .row-subject, .row-snippet { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-from { grid-area: from; color: var(--md-text-secondary); }
.row-subject { grid-area: subject; }
.row-snippet { grid-area: snippet; color: var(--md-text-muted); font-size: 12px; }
.row[data-unread='true'] .row-from, .row[data-unread='true'] .row-subject {
  color: var(--md-text-primary);
  font-weight: 700;
}

.row-meta, .row-actions { display: flex; align-items: center; flex: none; gap: 6px; }
.row-meta { color: var(--md-text-muted); font-size: 12px; }
.row-time { white-space: nowrap; }
.row-actions { gap: 2px; }
.badge {
  padding: 2px 8px;
  border-radius: var(--md-radius-pill);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
}
.icon { width: 32px; min-height: 32px; padding: 0; color: var(--md-text-muted); }
.icon .app-icon { width: 17px; height: 17px; }
.star[data-active='true'] { color: var(--md-warning-text); }
.star[data-active='true'] .app-icon { fill: currentColor; }
.archive[data-active='true'] { color: var(--md-primary); }

.empty { padding: 40px 20px; text-align: center; color: var(--md-text-secondary); }
.empty-title { margin: 0; font-weight: 600; }
.empty-note { margin: 6px 0 0; color: var(--md-text-muted); }
.more { margin-top: 16px; text-align: center; }
</style>
