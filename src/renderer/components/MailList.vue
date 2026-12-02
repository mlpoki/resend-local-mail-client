<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import {
  isTypingTarget,
  isUnread,
  moveFocus,
  receivedLabel,
  senderLabel,
  syncBadge,
} from './mail-list-format'
import { MAIL_PAGE_SIZES, useMail, type MailPageSize, type MailRow } from '../stores/mail'
import { useSync } from '../stores/sync'

const store = useMail()
const sync = useSync()

const emit = defineEmits<{
  (event: 'open', payload: { id: string }): void
}>()

const listContainerRef = ref<HTMLElement | null>(null)

onMounted(() => {
  void store.refresh()
})

let lastSyncedMailCount: number | null = null
watch(
  () => sync.report.value?.mailCount ?? null,
  (count) => {
    if (count === null) return
    if (lastSyncedMailCount === null) {
      lastSyncedMailCount = count
      if (
        store.loaded.value &&
        count !== store.total.value &&
        store.folder.value === 'inbox' &&
        store.address.value === null &&
        store.query.value.trim().length === 0
      ) {
        void store.refresh()
      }
      return
    }
    if (count !== lastSyncedMailCount) {
      lastSyncedMailCount = count
      void store.refresh()
    }
  },
)

const now = ref(new Date())
const CLOCK_MS = 30_000
let clock: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  clock = setInterval(() => {
    now.value = new Date()
  }, CLOCK_MS)
})

onBeforeUnmount(() => {
  if (clock !== null) clearInterval(clock)
})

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
const unreadOnScreen = computed(() => store.rows.value.filter((row) => !row.isRead).length)

async function markPageRead(): Promise<void> {
  await store.markPageRead()
}

const rangeStart = computed(() => {
  if (store.total.value === 0 || store.rows.value.length === 0) return 0
  return (store.pageIndex.value - 1) * store.pageSize.value + 1
})

const rangeEnd = computed(() => {
  if (rangeStart.value === 0) return 0
  return rangeStart.value + store.rows.value.length - 1
})

function scrollListTop(): void {
  const scroller = listContainerRef.value?.closest('.shell-scroll')
  if (scroller instanceof HTMLElement) {
    scroller.scrollTo({ top: 0, behavior: 'smooth' })
  }
}

async function goFirstPage(): Promise<void> {
  await store.firstPage()
  scrollListTop()
}

async function goPrevPage(): Promise<void> {
  await store.prevPage()
  scrollListTop()
}

async function goNextPage(): Promise<void> {
  await store.nextPage()
  scrollListTop()
}

async function onPageSizeChange(event: Event): Promise<void> {
  const value = Number((event.target as HTMLSelectElement).value) as MailPageSize
  await store.setPageSize(value)
  scrollListTop()
}

const focusedIndex = ref<number | null>(null)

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

watch(
  () => store.rows.value.length,
  (length) => {
    if (focusedIndex.value === null) return
    if (length === 0) focusedIndex.value = null
    else if (focusedIndex.value > length - 1) focusedIndex.value = length - 1
  },
)

function onListKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return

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
  if (move.loadMore && store.hasNextPage.value) void goNextPage()
}

function focusRow(index: number): void {
  const node = document.querySelector<HTMLElement>(`[data-row-index="${String(index)}"] .row-main`)
  node?.focus()
}

function onRowFocus(index: number): void {
  focusedIndex.value = index
}
</script>

<template>
  <section ref="listContainerRef" class="list-pane" aria-labelledby="mail-list-title">
    <header class="head">
      <h3 id="mail-list-title" class="list-subtitle">邮件列表</h3>
      <span class="head-actions">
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

    <p v-if="store.actionError.value !== null" class="action-error m3-fade-in" role="alert" data-testid="mail-action-error">
      {{ store.actionError.value }}
    </p>

    <p v-if="store.error.value !== null" class="read-error m3-fade-in" role="status" data-testid="mail-read-error">
      列表没能刷新（<code>{{ store.error.value.code }}</code>），下面是上次读到的内容。
    </p>

    <ol
      v-if="store.rows.value.length > 0"
      :key="`${store.folder.value}-${store.pageIndex.value}-${store.pageSize.value}`"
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

    <div v-if="showingEmpty" class="empty" data-testid="mail-list-empty">
      <p class="empty-title">这里没有符合条件的邮件。</p>
      <p v-if="store.address.value !== null" class="empty-note">
        正在按 <span class="m3-mono">{{ store.address.value }}</span> 筛选。
      </p>
      <p v-else-if="store.query.value.trim().length > 0" class="empty-note">
        没有找到包含「{{ store.query.value.trim() }}」的邮件。
      </p>
    </div>

    <footer v-if="store.loaded.value" class="pagination-bar">
      <div class="pagination-summary">
        <span data-testid="mail-pagination-summary">
          <template v-if="store.total.value === 0">共 0 封</template>
          <template v-else>第 {{ rangeStart }}–{{ rangeEnd }} 封 / 共 {{ store.total.value }} 封</template>
        </span>
        <template v-if="store.unreadTotal.value > 0">
          · <span class="unread-count" data-testid="unread-count">{{ store.unreadTotal.value }} 未读</span>
        </template>
      </div>

      <div class="pagination-controls">
        <label class="page-size-label">
          <span>每页</span>
          <select
            class="page-size-select"
            data-testid="mail-page-size"
            aria-label="每页显示封数"
            :value="store.pageSize.value"
            :disabled="store.loading.value"
            @change="onPageSizeChange"
          >
            <option v-for="size in MAIL_PAGE_SIZES" :key="size" :value="size">{{ size }} 封</option>
          </select>
        </label>

        <div class="page-buttons">
          <button
            type="button"
            class="page-btn m3-button m3-button--text"
            data-testid="mail-page-first"
            :disabled="!store.hasPrevPage.value || store.loading.value"
            @click="goFirstPage"
          >
            首页
          </button>
          <button
            type="button"
            class="page-btn m3-button m3-button--text"
            data-testid="mail-page-prev"
            :disabled="!store.hasPrevPage.value || store.loading.value"
            @click="goPrevPage"
          >
            <AppIcon name="chevronLeft" />
            上一页
          </button>
          <span class="page-indicator">第 {{ store.pageIndex.value }} / {{ store.pageCount.value }} 页</span>
          <button
            type="button"
            class="page-btn m3-button m3-button--text"
            data-testid="mail-page-next"
            :disabled="!store.hasNextPage.value || store.loading.value"
            @click="goNextPage"
          >
            下一页
            <AppIcon name="chevronRight" />
          </button>
        </div>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 32px;
}

.list-subtitle {
  margin: 0;
  color: var(--md-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.unread-count {
  color: var(--md-primary);
  font-weight: 650;
}

.action-error,
.read-error {
  margin: 10px 0 0;
  padding: 9px 12px;
  border-radius: var(--md-radius-input);
}

.action-error {
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}

.read-error {
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
}

.rows {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
}

.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-inline-end: 4px;
  border-radius: var(--md-radius-input);
  border-block-end: 1px solid var(--md-hairline);
  transition:
    background-color var(--md-motion-state),
    transform var(--md-motion-state);
}

.row:first-child {
  border-block-start: 1px solid var(--md-hairline);
}

.row:hover,
.row[data-focused='true'] {
  background: var(--md-surface-container-low);
  transform: translateY(-1px);
}

.row:active {
  background: var(--md-surface-container);
}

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

.row-main:focus-visible {
  outline-offset: -2px;
}

.row[data-unread='true'] .row-main::before {
  position: absolute;
  inset-inline-start: 6px;
  top: calc(50% - 3px);
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--md-primary);
  content: '';
}

.row-from,
.row-subject,
.row-snippet {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-from {
  grid-area: from;
  color: var(--md-text-secondary);
}

.row-subject {
  grid-area: subject;
}

.row-snippet {
  grid-area: snippet;
  color: var(--md-text-muted);
  font-size: 12px;
}

.row[data-unread='true'] .row-from,
.row[data-unread='true'] .row-subject {
  color: var(--md-text-primary);
  font-weight: 700;
}

.row-meta,
.row-actions {
  display: flex;
  align-items: center;
  flex: none;
  gap: 6px;
}

.row-meta {
  color: var(--md-text-muted);
  font-size: 12px;
}

.row-time {
  white-space: nowrap;
}

.row-actions {
  gap: 2px;
  opacity: 0.72;
  transition: opacity var(--md-motion-state);
}

.row:hover .row-actions,
.row[data-focused='true'] .row-actions,
.row-actions:has([data-active='true']) {
  opacity: 1;
}

.badge {
  padding: 2px 8px;
  border-radius: var(--md-radius-pill);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
}

.icon {
  width: 32px;
  min-height: 32px;
  padding: 0;
  color: var(--md-text-muted);
}

.icon .app-icon {
  width: 17px;
  height: 17px;
}

.star[data-active='true'] {
  color: var(--md-warning-text);
}

.star[data-active='true'] .app-icon {
  fill: currentColor;
}

.archive[data-active='true'] {
  color: var(--md-primary);
}

.empty {
  padding: 40px 20px;
  text-align: center;
  color: var(--md-text-secondary);
}

.empty-title {
  margin: 0;
  font-weight: 600;
}

.empty-note {
  margin: 6px 0 0;
  color: var(--md-text-muted);
}

.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--md-hairline);
  font-size: 12px;
  color: var(--md-text-muted);
}

.pagination-summary {
  display: flex;
  align-items: center;
  gap: 4px;
}

.pagination-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
}

.page-size-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.page-size-select {
  min-height: 28px;
  padding: 2px 8px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-low);
  color: var(--md-text-primary);
  font-size: 12px;
  cursor: pointer;
}

.page-buttons {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.page-btn {
  min-height: 28px;
  padding: 3px 9px;
  font-size: 12px;
}

.page-btn .app-icon {
  width: 14px;
  height: 14px;
}

.page-indicator {
  padding: 0 4px;
  color: var(--md-text-secondary);
  font-weight: 600;
}
</style>
