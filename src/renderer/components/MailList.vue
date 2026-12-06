<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import MailDeleteDialog from './MailDeleteDialog.vue'
import ThemeSelect from './ThemeSelect.vue'
import {
  isTypingTarget,
  isUnread,
  moveFocus,
  receivedLabel,
  senderLabel,
  syncBadge,
} from './mail-list-format'
import { copyText, openContextMenu, showToast } from '../stores/context-menu'
import { MAIL_PAGE_SIZES, useMail, type MailPageSize, type MailRow } from '../stores/mail'
import { useSync } from '../stores/sync'

const deleteTarget = ref<{ id: string } | null>(null)
const store = useMail()
const sync = useSync()

const emit = defineEmits<{
  (event: 'open', payload: { id: string }): void
  (event: 'reply', payload: { id: string }): void
}>()

const listContainerRef = ref<HTMLElement | null>(null)
const showBackToTop = ref(false)
let scrollerEl: HTMLElement | null = null

const pageSizeOptions = MAIL_PAGE_SIZES.map((size) => ({
  value: size,
  label: `${size} 封`,
}))

onMounted(() => {
  if (store.pageIndex.value > 1) void store.refillCurrentPage()
  else void store.refresh()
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

async function moveToTrash(row: MailRow, event: Event): Promise<void> {
  event.stopPropagation()
  const outcome = await store.softDelete(row.id)
  if (outcome.ok) showToast('已移至回收站')
}

async function restoreRow(row: MailRow, event: Event): Promise<void> {
  event.stopPropagation()
  const outcome = await store.restore(row.id)
  if (outcome.ok) showToast('已恢复邮件')
}

const showingEmpty = computed(() => store.loaded.value && store.rows.value.length === 0)

const rangeStart = computed(() => {
  if (store.total.value === 0 || store.rows.value.length === 0) return 0
  return (store.pageIndex.value - 1) * store.pageSize.value + 1
})

const rangeEnd = computed(() => {
  if (rangeStart.value === 0) return 0
  return rangeStart.value + store.rows.value.length - 1
})

function updateBackToTop(): void {
  if (scrollerEl === null) {
    showBackToTop.value = false
    return
  }
  const maxScroll = scrollerEl.scrollHeight - scrollerEl.clientHeight
  showBackToTop.value = maxScroll > 0 && scrollerEl.scrollTop / maxScroll >= 0.3
}

function scrollListTop(): void {
  const scroller = scrollerEl ?? listContainerRef.value?.closest('.shell-scroll')
  if (scroller instanceof HTMLElement) {
    scroller.scrollTo({ top: 0, behavior: 'smooth' })
  }
}

onMounted(() => {
  const found = listContainerRef.value?.closest('.shell-scroll')
  if (found instanceof HTMLElement) {
    scrollerEl = found
    scrollerEl.addEventListener('scroll', updateBackToTop, { passive: true })
  }
  window.addEventListener('resize', updateBackToTop)
  void nextTick(updateBackToTop)
})

onBeforeUnmount(() => {
  scrollerEl?.removeEventListener('scroll', updateBackToTop)
  scrollerEl = null
  window.removeEventListener('resize', updateBackToTop)
})

watch(
  () => [store.rows.value.length, store.pageSize.value, store.pageIndex.value],
  () => {
    void nextTick(updateBackToTop)
  },
)

async function goFirstPage(): Promise<void> {
  await store.firstPage()
}

async function goPrevPage(): Promise<void> {
  await store.prevPage()
}

async function goNextPage(): Promise<void> {
  await store.nextPage()
}

async function onPageSizeChange(value: string | number): Promise<void> {
  await store.setPageSize(Number(value) as MailPageSize)
}

function openRowMenu(row: MailRow, event: MouseEvent): void {
  const permanentAction = {
    label: '彻底删除',
    icon: 'permanentDelete' as const,
    danger: true,
    action: () => { deleteTarget.value = { id: row.id } },
  }
  const isTrash = store.folder.value === 'trash'
  if (isTrash) {
    openContextMenu(event, [
      {
        label: '打开邮件',
        icon: 'mailOpen',
        action: () => open(row),
      },
      {
        label: '恢复邮件',
        icon: 'restore',
        action: async () => {
          const outcome = await store.restore(row.id)
          if (outcome.ok) showToast('已恢复邮件')
        },
      },
      permanentAction,
      { type: 'divider' },
      {
        label: '复制',
        icon: 'copy',
        children: [
          {
            label: '复制发件人地址',
            icon: 'copy',
            action: () => copyText(row.from, '已复制发件人地址'),
          },
          {
            label: '复制邮件主题',
            icon: 'copy',
            action: () => copyText(row.subject || '（无主题）', '已复制邮件主题'),
          },
        ],
      },
    ])
    return
  }

  openContextMenu(event, [
    {
      label: '打开邮件',
      icon: 'mailOpen',
      action: () => open(row),
    },
    {
      label: row.isRead ? '标为未读' : '标为已读',
      icon: 'check',
      action: () => store.setRead(row.id, !row.isRead),
    },
    {
      label: row.isStarred ? '取消星标' : '加上星标',
      icon: 'star',
      action: () => store.setStarred(row.id, !row.isStarred),
    },
    {
      label: row.isArchived ? '移回收件箱' : '归档',
      icon: 'archive',
      action: () => store.setArchived(row.id, !row.isArchived),
    },
    {
      label: '回复此邮件',
      icon: 'reply',
      action: () => emit('reply', { id: row.id }),
    },
    { type: 'divider' },
    {
      label: '复制',
      icon: 'copy',
      children: [
        {
          label: '复制发件人地址',
          icon: 'copy',
          action: () => copyText(row.from, '已复制发件人地址'),
        },
        {
          label: '复制邮件主题',
          icon: 'copy',
          action: () => copyText(row.subject || '（无主题）', '已复制邮件主题'),
        },
      ],
    },
    { type: 'divider' },
    {
      label: '移至回收站',
      icon: 'trash',
      danger: true,
      action: async () => {
        const outcome = await store.softDelete(row.id)
        if (outcome.ok) showToast('已移至回收站')
      },
    },
    permanentAction,
  ])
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
  <section ref="listContainerRef" class="list-pane" aria-label="邮件列表">
    <p v-if="store.actionError.value !== null" class="action-error m3-fade-in" role="alert" data-testid="mail-action-error">
      {{ store.actionError.value }}
    </p>

    <p v-if="store.error.value !== null" class="read-error m3-fade-in" role="status" data-testid="mail-read-error">
      列表没能刷新（<code>{{ store.error.value.code }}</code>），下面是上次读到的内容。
    </p>

    <MailDeleteDialog v-if="deleteTarget" :target="deleteTarget"
      @cancel="deleteTarget = null" @deleted="deleteTarget = null" />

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
        @contextmenu.prevent="openRowMenu(row, $event)"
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
          <template v-if="store.folder.value === 'trash'">
            <button
              type="button"
              class="icon restore m3-button m3-button--text"
              title="恢复邮件"
              aria-label="恢复邮件"
              :data-testid="`restore-${row.id}`"
              @click="restoreRow(row, $event)"
            >
              <AppIcon name="restore" />
            </button>
          </template>
          <template v-else>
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
            <button
              type="button"
              class="icon trash m3-button m3-button--text"
              title="移至回收站"
              aria-label="移至回收站"
              :data-testid="`trash-${row.id}`"
              @click="moveToTrash(row, $event)"
            >
              <AppIcon name="trash" />
            </button>
          </template>
          <button type="button" class="icon delete m3-button m3-button--text" title="彻底删除" aria-label="彻底删除"
            :data-testid="`permanent-delete-${row.id}`" @click.stop="deleteTarget = { id: row.id }">
            <AppIcon name="permanentDelete" />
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
        <div class="page-size-label">
          <span>每页</span>
          <ThemeSelect
            size="sm"
            test-id="mail-page-size"
            aria-label="每页显示封数"
            :model-value="store.pageSize.value"
            :options="pageSizeOptions"
            :disabled="store.loading.value"
            @change="onPageSizeChange"
          />
        </div>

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

    <Teleport to="body">
      <Transition name="back-to-top-fade">
        <button
          v-if="showBackToTop"
          type="button"
          class="back-to-top"
          data-testid="mail-back-to-top"
          aria-label="回到顶部"
          title="回到顶部"
          @click="scrollListTop"
        >
          <AppIcon name="arrowUp" />
        </button>
      </Transition>
    </Teleport>
  </section>
</template>

<style scoped>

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
  margin: 0;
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
  gap: 1px 12px;
  padding: 5px 6px 5px 19px;
  border: 0;
  background: transparent;
  line-height: 1.35;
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

.trash:hover {
  color: var(--md-danger-text);
}

.restore:hover {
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
  gap: 8px 16px;
  margin-top: 8px;
  padding-top: 8px;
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

.back-to-top {
  position: fixed;
  right: 28px;
  bottom: 24px;
  z-index: 900;
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  padding: 0;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: 50%;
  background: color-mix(in srgb, var(--md-secondary-container) 82%, var(--md-popover-bg, #ffffff));
  color: var(--md-on-secondary-container);
  backdrop-filter: var(--md-glass-filter, blur(14px));
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.16);
  cursor: pointer;
  transition:
    transform var(--md-motion-state),
    box-shadow var(--md-motion-state),
    background-color var(--md-motion-state);
}

.back-to-top:hover {
  transform: translateY(-2px);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.22);
}

.back-to-top:active {
  transform: scale(0.96);
}

.back-to-top .app-icon {
  width: 19px;
  height: 19px;
}

.back-to-top.back-to-top-fade-enter-active {
  transition:
    opacity 220ms var(--md-motion-emphasized),
    transform 220ms var(--md-motion-emphasized);
}

.back-to-top.back-to-top-fade-leave-active {
  transition:
    opacity 180ms var(--md-motion-exit),
    transform 180ms var(--md-motion-exit);
  pointer-events: none;
}

.back-to-top.back-to-top-fade-enter-from,
.back-to-top.back-to-top-fade-leave-to {
  opacity: 0;
  transform: translateY(10px) scale(0.88);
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
