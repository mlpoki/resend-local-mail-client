<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import ThemeSelect from './ThemeSelect.vue'
import type { AddressEntry } from '../stores/mail'

const ADDRESS_PAGE_SIZES = [20, 50, 100] as const
type AddressPageSize = (typeof ADDRESS_PAGE_SIZES)[number]
const PAGE_SIZE_STORAGE_KEY = 'addressModalPageSize'

type AddressFilterTab = 'all' | 'visible' | 'hidden'

function isValidPageSize(value: unknown): value is AddressPageSize {
  return typeof value === 'number' && (ADDRESS_PAGE_SIZES as readonly number[]).includes(value)
}

function readSavedPageSize(): AddressPageSize {
  try {
    if (typeof localStorage === 'undefined') return 20
    const raw = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY))
    return isValidPageSize(raw) ? raw : 20
  } catch {
    return 20
  }
}

function savePageSize(size: AddressPageSize): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(size))
    }
  } catch {
    // Ignore storage unavailability.
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

const props = defineProps<{
  open: boolean
  getOriginRect: () => DOMRect | null
  addresses: readonly AddressEntry[]
  activeAddress: string | null
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'select', entry: AddressEntry): void
  (event: 'toggle-pin', entry: AddressEntry): void
  (event: 'toggle-hide', entry: AddressEntry): void
  (event: 'context-menu', entry: AddressEntry, mouseEvent: MouseEvent): void
}>()

const rendered = ref(false)
const closing = ref(false)
const backdropRef = ref<HTMLElement | null>(null)
const cardRef = ref<HTMLElement | null>(null)

const activeTab = ref<AddressFilterTab>('all')
const search = ref('')
const pageSize = ref<AddressPageSize>(readSavedPageSize())
const pageIndex = ref(1)

let activeAnimations: Animation[] = []

function cancelActiveAnimations(): void {
  for (const anim of activeAnimations) {
    try {
      anim.cancel()
    } catch {
      // Ignore already finished animations.
    }
  }
  activeAnimations = []
}

function computeOriginTransform(origin: DOMRect | null, target: DOMRect): { dx: number; dy: number; sx: number; sy: number } {
  if (origin === null || origin.width <= 0 || origin.height <= 0 || target.width <= 0 || target.height <= 0) {
    return { dx: -160, dy: 40, sx: 0.38, sy: 0.24 }
  }
  const dx = origin.left + origin.width / 2 - (target.left + target.width / 2)
  const dy = origin.top + origin.height / 2 - (target.top + target.height / 2)
  const sx = Math.max(0.18, Math.min(0.92, origin.width / target.width))
  const sy = Math.max(0.08, Math.min(0.92, origin.height / target.height))
  return { dx, dy, sx, sy }
}

async function runOpenAnimation(): Promise<void> {
  closing.value = false
  rendered.value = true
  await nextTick()

  const card = cardRef.value
  const backdrop = backdropRef.value
  if (card === null || backdrop === null) return
  if (prefersReducedMotion() || typeof card.animate !== 'function' || typeof backdrop.animate !== 'function') {
    return
  }

  cancelActiveAnimations()
  const target = card.getBoundingClientRect()
  const origin = props.getOriginRect()
  const { dx, dy, sx, sy } = computeOriginTransform(origin, target)

  const backdropAnim = backdrop.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: 260,
    easing: 'cubic-bezier(0.2, 0, 0, 1)',
    fill: 'both',
  })
  const cardAnim = card.animate(
    [
      {
        opacity: 0.2,
        transform: `translate(${String(dx)}px, ${String(dy)}px) scale(${String(sx)}, ${String(sy)})`,
      },
      {
        opacity: 1,
        transform: 'translate(0px, 0px) scale(1, 1)',
      },
    ],
    {
      duration: 300,
      easing: 'cubic-bezier(0.2, 0, 0, 1)',
      fill: 'both',
    },
  )
  activeAnimations = [backdropAnim, cardAnim]

  await Promise.allSettled([backdropAnim.finished, cardAnim.finished])
  if (!closing.value) {
    cancelActiveAnimations()
  }
}

async function requestClose(notifyParent = true): Promise<void> {
  if (!rendered.value || closing.value) return
  closing.value = true

  const card = cardRef.value
  const backdrop = backdropRef.value
  if (
    card === null ||
    backdrop === null ||
    prefersReducedMotion() ||
    typeof card.animate !== 'function' ||
    typeof backdrop.animate !== 'function'
  ) {
    rendered.value = false
    closing.value = false
    if (notifyParent) emit('close')
    return
  }

  cancelActiveAnimations()
  const target = card.getBoundingClientRect()
  const origin = props.getOriginRect()
  const { dx, dy, sx, sy } = computeOriginTransform(origin, target)

  const backdropAnim = backdrop.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 210,
    easing: 'cubic-bezier(0.3, 0, 0.8, 0.15)',
    fill: 'forwards',
  })
  const cardAnim = card.animate(
    [
      {
        opacity: 1,
        transform: 'translate(0px, 0px) scale(1, 1)',
      },
      {
        opacity: 0.08,
        transform: `translate(${String(dx)}px, ${String(dy)}px) scale(${String(sx)}, ${String(sy)})`,
      },
    ],
    {
      duration: 240,
      easing: 'cubic-bezier(0.3, 0, 0.8, 0.15)',
      fill: 'forwards',
    },
  )
  activeAnimations = [backdropAnim, cardAnim]

  await Promise.allSettled([backdropAnim.finished, cardAnim.finished])
  cancelActiveAnimations()
  rendered.value = false
  closing.value = false
  if (notifyParent) emit('close')
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      pageIndex.value = 1
      void runOpenAnimation()
    } else if (rendered.value && !closing.value) {
      void requestClose(false)
    }
  },
  { immediate: true },
)

const pageSizeOptions = ADDRESS_PAGE_SIZES.map((size) => ({
  value: size,
  label: `${size} 个`,
}))

const visibleCount = computed(() => props.addresses.filter((entry) => !entry.hidden).length)
const hiddenCount = computed(() => props.addresses.filter((entry) => Boolean(entry.hidden)).length)

const filteredAddresses = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return props.addresses.filter((entry) => {
    if (activeTab.value === 'visible' && entry.hidden) return false
    if (activeTab.value === 'hidden' && !entry.hidden) return false
    if (keyword.length > 0 && !entry.address.toLowerCase().includes(keyword)) return false
    return true
  })
})

const pageCount = computed(() => Math.max(1, Math.ceil(filteredAddresses.value.length / pageSize.value)))

watch([filteredAddresses, pageSize], () => {
  if (pageIndex.value > pageCount.value) {
    pageIndex.value = pageCount.value
  }
})

watch([activeTab, search], () => {
  pageIndex.value = 1
})

const pagedAddresses = computed(() => {
  const start = (pageIndex.value - 1) * pageSize.value
  return filteredAddresses.value.slice(start, start + pageSize.value)
})

const rangeStart = computed(() => {
  if (filteredAddresses.value.length === 0 || pagedAddresses.value.length === 0) return 0
  return (pageIndex.value - 1) * pageSize.value + 1
})

const rangeEnd = computed(() => {
  if (rangeStart.value === 0) return 0
  return rangeStart.value + pagedAddresses.value.length - 1
})

function onPageSizeChange(value: string | number): void {
  const parsed = Number(value)
  const next: AddressPageSize = isValidPageSize(parsed) ? parsed : 20
  pageSize.value = next
  savePageSize(next)
  pageIndex.value = 1
}

function goFirstPage(): void {
  pageIndex.value = 1
}

function goPrevPage(): void {
  if (pageIndex.value > 1) pageIndex.value -= 1
}

function goNextPage(): void {
  if (pageIndex.value < pageCount.value) pageIndex.value += 1
}

function handleSelect(entry: AddressEntry): void {
  if (entry.hidden) return
  emit('select', entry)
  void requestClose(true)
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && rendered.value && !closing.value) {
    event.preventDefault()
    void requestClose(true)
  }
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
})

onBeforeUnmount(() => {
  cancelActiveAnimations()
  window.removeEventListener('keydown', onWindowKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="rendered"
      ref="backdropRef"
      class="addr-modal-backdrop"
      :class="{ 'is-closing': closing }"
      data-testid="address-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="address-modal-title"
      @click.self="requestClose(true)"
    >
      <div ref="cardRef" class="addr-modal-card" data-testid="address-modal">
        <header class="addr-modal-header">
          <div class="addr-modal-title-wrap">
            <AppIcon name="atSign" class="addr-modal-title-icon" />
            <h2 id="address-modal-title">收件地址</h2>
            <span class="addr-modal-count">{{ addresses.length }} 个</span>
          </div>
          <button
            type="button"
            class="addr-modal-close m3-button m3-button--text"
            data-testid="address-modal-close"
            aria-label="关闭收件地址弹窗"
            title="关闭"
            @click="requestClose(true)"
          >
            <AppIcon name="close" />
          </button>
        </header>

        <div class="addr-modal-toolbar">
          <div class="addr-filter-tabs" role="tablist" aria-label="收件地址状态筛选">
            <button
              type="button"
              role="tab"
              class="addr-tab"
              :aria-selected="activeTab === 'all'"
              :data-active="activeTab === 'all'"
              data-testid="address-modal-tab-all"
              @click="activeTab = 'all'"
            >
              全部 ({{ addresses.length }})
            </button>
            <button
              type="button"
              role="tab"
              class="addr-tab"
              :aria-selected="activeTab === 'visible'"
              :data-active="activeTab === 'visible'"
              data-testid="address-modal-tab-visible"
              @click="activeTab = 'visible'"
            >
              正常 ({{ visibleCount }})
            </button>
            <button
              type="button"
              role="tab"
              class="addr-tab"
              :aria-selected="activeTab === 'hidden'"
              :data-active="activeTab === 'hidden'"
              data-testid="address-modal-tab-hidden"
              @click="activeTab = 'hidden'"
            >
              已隐藏 ({{ hiddenCount }})
            </button>
          </div>

          <div class="addr-modal-search-box">
            <AppIcon name="search" />
            <input
              v-model="search"
              type="search"
              class="addr-modal-search-input m3-input"
              placeholder="搜索收件地址…"
              aria-label="搜索收件地址"
              data-testid="address-modal-search"
            />
          </div>
        </div>

        <div class="addr-modal-body">
          <div v-if="pagedAddresses.length === 0" class="addr-modal-empty" data-testid="address-modal-empty">
            没有符合条件的收件地址
          </div>

          <ul v-else class="addr-modal-list" data-testid="address-modal-list">
            <li
              v-for="entry in pagedAddresses"
              :key="entry.address"
              class="addr-modal-row"
              :data-active="activeAddress === entry.address"
              :data-pinned="Boolean(entry.pinnedAt)"
              :data-hidden="Boolean(entry.hidden)"
              :data-testid="`address-modal-row-${entry.address}`"
              @contextmenu.prevent="emit('context-menu', entry, $event)"
            >
              <button
                type="button"
                class="addr-modal-row-main"
                :disabled="Boolean(entry.hidden)"
                :title="entry.hidden ? '该地址已隐藏，取消隐藏后即可按此地址筛选' : `按 ${entry.address} 筛选`"
                @click="handleSelect(entry)"
              >
                <span class="addr-modal-name m3-mono">{{ entry.address }}</span>
                <span v-if="entry.pinnedAt" class="addr-badge addr-badge--pinned">已置顶</span>
                <span v-if="entry.hidden" class="addr-badge addr-badge--hidden">已隐藏</span>
                <span class="addr-modal-mail-count">{{ entry.count }} 封</span>
              </button>

              <div class="addr-modal-row-actions">
                <button
                  type="button"
                  class="addr-action-btn m3-button m3-button--text"
                  :data-active="Boolean(entry.pinnedAt)"
                  :title="entry.pinnedAt ? '取消置顶' : '置顶该地址'"
                  :aria-label="entry.pinnedAt ? '取消置顶' : '置顶该地址'"
                  :data-testid="`address-modal-pin-${entry.address}`"
                  @click.stop="emit('toggle-pin', entry)"
                >
                  <AppIcon name="pin" />
                </button>
                <button
                  type="button"
                  class="addr-action-btn m3-button m3-button--text"
                  :data-active="Boolean(entry.hidden)"
                  :title="entry.hidden ? '取消隐藏' : '隐藏该地址'"
                  :aria-label="entry.hidden ? '取消隐藏' : '隐藏该地址'"
                  :data-testid="`address-modal-hide-${entry.address}`"
                  @click.stop="emit('toggle-hide', entry)"
                >
                  <AppIcon :name="entry.hidden ? 'eye' : 'eyeOff'" />
                </button>
              </div>
            </li>
          </ul>
        </div>

        <footer class="addr-modal-footer">
          <span class="addr-pagination-summary" data-testid="address-modal-summary">
            <template v-if="filteredAddresses.length === 0">共 0 个</template>
            <template v-else>第 {{ rangeStart }}–{{ rangeEnd }} 个 / 共 {{ filteredAddresses.length }} 个</template>
          </span>

          <div class="addr-pagination-controls">
            <div class="addr-page-size">
              <span>每页</span>
              <ThemeSelect
                size="sm"
                test-id="address-modal-page-size"
                aria-label="每页显示地址数"
                :model-value="pageSize"
                :options="pageSizeOptions"
                @change="onPageSizeChange"
              />
            </div>

            <div class="addr-page-buttons">
              <button
                type="button"
                class="page-btn m3-button m3-button--text"
                data-testid="address-modal-page-first"
                :disabled="pageIndex <= 1"
                @click="goFirstPage"
              >
                首页
              </button>
              <button
                type="button"
                class="page-btn m3-button m3-button--text"
                data-testid="address-modal-page-prev"
                :disabled="pageIndex <= 1"
                @click="goPrevPage"
              >
                <AppIcon name="chevronLeft" />
                上一页
              </button>
              <span class="page-indicator">第 {{ pageIndex }} / {{ pageCount }} 页</span>
              <button
                type="button"
                class="page-btn m3-button m3-button--text"
                data-testid="address-modal-page-next"
                :disabled="pageIndex >= pageCount"
                @click="goNextPage"
              >
                下一页
                <AppIcon name="chevronRight" />
              </button>
            </div>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.addr-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 950;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgb(0 0 0 / 42%);
  backdrop-filter: blur(6px);
}

.addr-modal-backdrop.is-closing {
  pointer-events: none;
}

.addr-modal-card {
  display: flex;
  flex-direction: column;
  width: min(720px, 94vw);
  max-height: min(640px, 84vh);
  padding: 18px 20px 14px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-workspace);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, blur(20px));
  box-shadow: 0 22px 54px rgb(0 0 0 / 28%);
  transform-origin: center center;
  will-change: transform, opacity;
}

.addr-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--md-hairline);
}

.addr-modal-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.addr-modal-title-icon {
  width: 19px;
  height: 19px;
  color: var(--md-primary);
}

.addr-modal-title-wrap h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}

.addr-modal-count {
  padding: 2px 9px;
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container);
  color: var(--md-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.addr-modal-close {
  width: 34px;
  min-height: 34px;
  padding: 0;
  border-radius: 50%;
  color: var(--md-text-secondary);
}

.addr-modal-close .app-icon {
  width: 18px;
  height: 18px;
}

.addr-modal-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding: 12px 0;
}

.addr-filter-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-low);
}

.addr-tab {
  min-height: 28px;
  padding: 3px 11px;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color var(--md-motion-state), color var(--md-motion-state);
}

.addr-tab[data-active='true'] {
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
}

.addr-modal-search-box {
  position: relative;
  flex: 1 1 200px;
  max-width: 280px;
}

.addr-modal-search-box .app-icon {
  position: absolute;
  left: 11px;
  top: 50%;
  width: 14px;
  height: 14px;
  transform: translateY(-50%);
  color: var(--md-text-muted);
  pointer-events: none;
}

.addr-modal-search-input {
  width: 100%;
  min-height: 34px;
  padding: 5px 12px 5px 32px;
  border-radius: var(--md-radius-pill);
  background: var(--md-search);
  font-size: 13px;
}

.addr-modal-body {
  flex: 1;
  min-height: 180px;
  overflow-y: auto;
  padding-inline-end: 2px;
}

.addr-modal-empty {
  display: grid;
  place-items: center;
  min-height: 180px;
  color: var(--md-text-muted);
  font-size: 13px;
}

.addr-modal-list {
  list-style: none;
  display: grid;
  gap: 5px;
  margin: 0;
  padding: 2px 0;
}

.addr-modal-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px 4px 12px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container-low);
  transition:
    background-color var(--md-motion-state),
    border-color var(--md-motion-state);
}

.addr-modal-row:hover {
  background: var(--md-surface-container);
}

.addr-modal-row[data-pinned='true'] {
  border-color: var(--md-pin-border);
  background: var(--md-pin-bg);
}

.addr-modal-row[data-active='true'] {
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
}

.addr-modal-row[data-hidden='true'] {
  opacity: 0.72;
}

.addr-modal-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  min-height: 30px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.addr-modal-row-main:disabled {
  cursor: default;
}

.addr-modal-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 550;
}

.addr-badge {
  flex: none;
  padding: 1px 7px;
  border-radius: var(--md-radius-pill);
  font-size: 11px;
  font-weight: 600;
}

.addr-badge--pinned {
  border: 1px solid var(--md-pin-border);
  color: var(--md-pin-accent);
  background: transparent;
}

.addr-badge--hidden {
  background: var(--md-neutral-bg);
  color: var(--md-neutral-text);
}

.addr-modal-mail-count {
  flex: none;
  padding: 1px 8px;
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container);
  color: var(--md-text-muted);
  font-size: 11px;
  font-weight: 600;
}

.addr-modal-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.addr-action-btn {
  width: 30px;
  min-height: 30px;
  padding: 0;
  color: var(--md-text-muted);
}

.addr-action-btn .app-icon {
  width: 15px;
  height: 15px;
}

.addr-action-btn[data-active='true'] {
  color: var(--md-pin-accent);
}

.addr-modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--md-hairline);
  font-size: 12px;
  color: var(--md-text-muted);
}

.addr-pagination-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
}

.addr-page-size {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.addr-page-buttons {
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
