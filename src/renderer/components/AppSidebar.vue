<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MailFolder } from '../../shared/schemas/mail'
import AddressManagerModal from './AddressManagerModal.vue'
import AppIcon from './AppIcon.vue'
import SyncStatus from './SyncStatus.vue'
import { FOLDER_TABS, SIDEBAR_ADDRESS_LIMIT, visibleChips } from './mail-list-format'
import { copyText, openContextMenu, showToast } from '../stores/context-menu'
import { useMail, type AddressEntry } from '../stores/mail'

type AppView = 'inbox' | 'outbound' | 'domains' | 'identities' | 'settings'

const props = defineProps<{
  view: AppView
  composeActive: boolean
  windowFocused: boolean
}>()

const emit = defineEmits<{
  (event: 'compose'): void
  (event: 'select-inbox'): void
  (event: 'select-folder', folder: MailFolder): void
  (event: 'select-outbound'): void
  (event: 'select-domains'): void
  (event: 'select-identities'): void
  (event: 'select-settings'): void
  (event: 'open-credentials'): void
}>()

const SIDEBAR_STORAGE_KEY = 'sidebarCollapsed'
const SIDEBAR_WIDTH_KEY = 'sidebarWidth'
const SIDEBAR_DEFAULT_WIDTH = 224
const SIDEBAR_MIN_WIDTH = 180
const SIDEBAR_MAX_WIDTH = 340
const SIDEBAR_COLLAPSE_THRESHOLD = 130
const SIDEBAR_EXPAND_THRESHOLD = 110

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)))
}

function readSidebarCollapsed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function readSidebarWidth(): number {
  try {
    if (typeof localStorage === 'undefined') return SIDEBAR_DEFAULT_WIDTH
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY))
    return Number.isFinite(raw) && raw > 0 ? clampSidebarWidth(raw) : SIDEBAR_DEFAULT_WIDTH
  } catch {
    return SIDEBAR_DEFAULT_WIDTH
  }
}

function persistSidebarState(nextCollapsed: boolean, nextWidth: number): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, String(nextCollapsed))
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(nextWidth))
  } catch {
    // Ignore storage unavailability.
  }
}

const mail = useMail()
const collapsed = ref(readSidebarCollapsed())
const sidebarWidth = ref(readSidebarWidth())
const isResizing = ref(false)
const addressesSectionOpen = ref(true)
const chipsExpanded = ref(false)
const addressSearch = ref('')
const collapsedPopoverOpen = ref(false)
const addressManagerOpen = ref(false)

const sidebarRef = ref<HTMLElement | null>(null)
const navRef = ref<HTMLElement | null>(null)
const popoverWrapRef = ref<HTMLElement | null>(null)
const addressSectionRef = ref<HTMLElement | null>(null)
const pillTop = ref(0)
const pillHeight = ref(0)
const pillVisible = ref(false)
let resizeObserver: ResizeObserver | null = null
let activeResizeCleanup: (() => void) | null = null

const folderNavItems = FOLDER_TABS

const activeNavKey = computed<string | null>(() => {
  if (props.composeActive) return null
  if (props.view === 'inbox') return `folder-${mail.folder.value}`
  return `tab-${props.view}`
})

const visibleAddresses = computed(() =>
  mail.addresses.value.filter((entry) => !entry.hidden),
)

const primaryChipSlice = computed(() =>
  visibleChips(visibleAddresses.value, mail.address.value, false, SIDEBAR_ADDRESS_LIMIT),
)

const hasAddressSearch = computed(() => chipsExpanded.value && addressSearch.value.trim().length > 0)

const extraAddresses = computed(() => {
  const primarySet = new Set(primaryChipSlice.value.shown.map((entry) => entry.address))
  return visibleAddresses.value.filter((entry) => !primarySet.has(entry.address))
})

const searchMatchedAddresses = computed(() => {
  const keyword = addressSearch.value.trim().toLowerCase()
  if (keyword.length === 0) return visibleAddresses.value
  return visibleAddresses.value.filter((entry) => entry.address.toLowerCase().includes(keyword))
})

const popoverAddresses = computed(() => {
  const keyword = addressSearch.value.trim().toLowerCase()
  if (keyword.length === 0) return visibleAddresses.value
  return visibleAddresses.value.filter((entry) => entry.address.toLowerCase().includes(keyword))
})

function onResizeStart(event: PointerEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  activeResizeCleanup?.()

  const sidebarLeft = sidebarRef.value?.getBoundingClientRect().left ?? 0
  isResizing.value = true
  // Prevent immediate re-collapse right after expanding at clientX 110..130px until pointer moves past 130px.
  let suppressCollapseUntilPastThreshold = collapsed.value
  const prevUserSelect = document.body.style.userSelect
  const prevCursor = document.body.style.cursor
  document.body.style.userSelect = 'none'
  document.body.style.cursor = 'col-resize'

  const onPointerMove = (moveEvent: PointerEvent): void => {
    const offsetX = moveEvent.clientX - sidebarLeft
    if (!collapsed.value) {
      if (suppressCollapseUntilPastThreshold) {
        if (offsetX >= SIDEBAR_COLLAPSE_THRESHOLD) {
          suppressCollapseUntilPastThreshold = false
        } else {
          return
        }
      }
      if (offsetX < SIDEBAR_COLLAPSE_THRESHOLD) {
        collapsed.value = true
        collapsedPopoverOpen.value = false
      } else {
        sidebarWidth.value = clampSidebarWidth(offsetX)
      }
      return
    }
    if (moveEvent.clientX > SIDEBAR_EXPAND_THRESHOLD) {
      collapsed.value = false
      collapsedPopoverOpen.value = false
      suppressCollapseUntilPastThreshold = offsetX < SIDEBAR_COLLAPSE_THRESHOLD
      if (offsetX >= SIDEBAR_MIN_WIDTH) {
        sidebarWidth.value = clampSidebarWidth(offsetX)
      }
    }
  }

  const finishResize = (): void => {
    activeResizeCleanup?.()
    persistSidebarState(collapsed.value, sidebarWidth.value)
    schedulePillUpdate()
  }

  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', finishResize)
  window.addEventListener('pointercancel', finishResize)

  activeResizeCleanup = () => {
    isResizing.value = false
    document.body.style.userSelect = prevUserSelect
    document.body.style.cursor = prevCursor
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', finishResize)
    window.removeEventListener('pointercancel', finishResize)
    activeResizeCleanup = null
  }
}

function onResizeDoubleClick(): void {
  collapsed.value = !collapsed.value
  collapsedPopoverOpen.value = false
  persistSidebarState(collapsed.value, sidebarWidth.value)
  schedulePillUpdate()
}

function selectAddress(entry: AddressEntry): void {
  mail.setAddress(mail.address.value === entry.address ? null : entry.address)
  void mail.refresh()
  if (collapsed.value) collapsedPopoverOpen.value = false
}

async function togglePinAddress(entry: AddressEntry): Promise<void> {
  const nextPinned = !entry.pinnedAt
  const outcome = await mail.setAddressPreference(entry.address, { pinned: nextPinned })
  if (outcome.ok) showToast(nextPinned ? '已置顶该地址' : '已取消置顶')
}

async function toggleHideAddress(entry: AddressEntry): Promise<void> {
  const nextHidden = !entry.hidden
  const outcome = await mail.setAddressPreference(entry.address, { hidden: nextHidden })
  if (outcome.ok) showToast(nextHidden ? '已隐藏该地址' : '已取消隐藏')
}

function openAddressMenu(entry: AddressEntry, event: MouseEvent): void {
  const isSelected = mail.address.value === entry.address
  openContextMenu(event, [
    ...(!entry.hidden
      ? [
          {
            label: isSelected ? '取消筛选' : '按此地址筛选',
            icon: 'filter' as const,
            action: () => selectAddress(entry),
          },
        ]
      : []),
    {
      label: entry.pinnedAt ? '取消置顶' : '置顶该地址',
      icon: 'pin',
      action: () => togglePinAddress(entry),
    },
    {
      label: entry.hidden ? '取消隐藏' : '隐藏该地址',
      icon: entry.hidden ? 'eye' : 'eyeOff',
      action: () => toggleHideAddress(entry),
    },
    { type: 'divider' },
    {
      label: '复制收件地址',
      icon: 'copy',
      action: () => copyText(entry.address, '已复制收件地址'),
    },
  ])
}

function clearAddress(): void {
  mail.setAddress(null)
  void mail.refresh()
  if (collapsed.value) collapsedPopoverOpen.value = false
}

const showAddressMoreToggle = computed(
  () =>
    visibleAddresses.value.length > SIDEBAR_ADDRESS_LIMIT &&
    (chipsExpanded.value || primaryChipSlice.value.toggleLabel !== null),
)

function expandAllAddresses(): void {
  chipsExpanded.value = true
}

function collapseAddresses(): void {
  chipsExpanded.value = false
  addressSearch.value = ''
}

function toggleAddressChips(): void {
  if (chipsExpanded.value) collapseAddresses()
  else expandAllAddresses()
}

function getAddressModalOriginRect(): DOMRect | null {
  return addressSectionRef.value?.getBoundingClientRect() ?? null
}

function openAddressManagerModal(): void {
  collapsedPopoverOpen.value = false
  addressManagerOpen.value = true
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function onExtraEnter(element: Element, done: () => void): void {
  if (!(element instanceof HTMLElement) || typeof element.animate !== 'function' || prefersReducedMotion()) {
    done()
    return
  }
  const height = element.scrollHeight
  element.style.overflow = 'hidden'
  const anim = element.animate(
    [
      { height: '0px', opacity: 0, transform: 'translateY(-6px)' },
      { height: `${String(height)}px`, opacity: 1, transform: 'translateY(0)' },
    ],
    { duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
  )
  const finish = () => {
    element.style.overflow = ''
    done()
  }
  anim.onfinish = finish
  anim.oncancel = finish
}

function onExtraLeave(element: Element, done: () => void): void {
  if (!(element instanceof HTMLElement) || typeof element.animate !== 'function' || prefersReducedMotion()) {
    done()
    return
  }
  const height = element.scrollHeight
  element.style.overflow = 'hidden'
  const anim = element.animate(
    [
      { height: `${String(height)}px`, opacity: 1, transform: 'translateY(0)' },
      { height: '0px', opacity: 0, transform: 'translateY(-6px)' },
    ],
    { duration: 200, easing: 'cubic-bezier(0.3, 0, 0.8, 0.15)', fill: 'forwards' },
  )
  anim.onfinish = () => done()
  anim.oncancel = () => done()
}

function updatePillPosition(): void {
  const nav = navRef.value
  const key = activeNavKey.value
  if (nav === null || key === null) {
    pillVisible.value = false
    return
  }
  const target = nav.querySelector<HTMLElement>(`[data-nav-key="${key}"]`)
  if (target === null) {
    pillVisible.value = false
    return
  }
  const navRect = nav.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  if (targetRect.height <= 0) {
    pillVisible.value = false
    return
  }
  pillTop.value = targetRect.top - navRect.top + nav.scrollTop
  pillHeight.value = targetRect.height
  pillVisible.value = true
}

function schedulePillUpdate(): void {
  void nextTick(() => {
    requestAnimationFrame(updatePillPosition)
  })
}

watch(
  [activeNavKey, collapsed, addressesSectionOpen, chipsExpanded, () => visibleAddresses.value.length],
  schedulePillUpdate,
  { immediate: true },
)

function onDocumentPointerDown(event: Event): void {
  if (!collapsedPopoverOpen.value) return
  const target = event.target as Node | null
  if (target !== null && popoverWrapRef.value?.contains(target) === true) return
  collapsedPopoverOpen.value = false
}

function onSidebarKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && collapsedPopoverOpen.value) {
    collapsedPopoverOpen.value = false
  }
}

onMounted(() => {
  schedulePillUpdate()
  if (typeof ResizeObserver !== 'undefined' && navRef.value !== null) {
    resizeObserver = new ResizeObserver(updatePillPosition)
    resizeObserver.observe(navRef.value)
  }
  window.addEventListener('resize', updatePillPosition)
  window.addEventListener('keydown', onSidebarKeydown)
  document.addEventListener('pointerdown', onDocumentPointerDown)
})

onBeforeUnmount(() => {
  activeResizeCleanup?.()
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('resize', updatePillPosition)
  window.removeEventListener('keydown', onSidebarKeydown)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})
</script>

<template>
  <aside
    ref="sidebarRef"
    class="sidebar"
    :class="{ 'is-collapsed': collapsed, 'is-resizing': isResizing }"
    :data-collapsed="collapsed"
    :style="collapsed ? undefined : { width: `${sidebarWidth}px` }"
    aria-label="主导航"
  >
    <div class="sidebar-top">
      <div class="brand" :title="collapsed ? 'Resend Local Mail' : undefined">
        <span class="brand-mark" aria-hidden="true">
          <AppIcon name="mail" />
        </span>
        <span v-if="!collapsed" class="brand-name">Resend Local Mail</span>
      </div>
    </div>

    <div class="compose-wrap">
      <button
        type="button"
        class="compose-fab m3-button"
        :title="collapsed ? '写信' : undefined"
        aria-label="写信"
        data-testid="btn-compose"
        @click="emit('compose')"
      >
        <AppIcon name="edit" />
        <span v-if="!collapsed">写信</span>
      </button>
    </div>

    <nav ref="navRef" class="nav-scroll" aria-label="邮件与功能导航">
      <div
        aria-hidden="true"
        class="nav-pill"
        :style="{
          opacity: pillVisible ? 1 : 0,
          height: `${String(pillHeight)}px`,
          transform: `translateY(${String(pillTop)}px)`,
        }"
      ></div>

      <div class="nav-group">
        <template v-for="item in folderNavItems" :key="item.folder">
          <!--
            `inbox` carries both `tab-inbox` (top-level view anchor) and `folder-inbox` (folder anchor)
            so existing E2E selectors for either work seamlessly on the merged sidebar item.
          -->
          <div
            v-if="item.folder === 'inbox'"
            class="nav-item-wrap"
            data-testid="tab-inbox"
            :data-active="view === 'inbox' && !composeActive"
            @click="emit('select-inbox')"
          >
            <button
              type="button"
              class="nav-item"
              data-nav-key="folder-inbox"
              data-testid="folder-inbox"
              :data-active="view === 'inbox' && !composeActive && mail.folder.value === 'inbox'"
              :title="collapsed ? item.label : undefined"
              @click.stop="emit('select-folder', 'inbox')"
            >
              <AppIcon :name="item.icon" />
              <span v-if="!collapsed" class="nav-label">{{ item.label }}</span>
              <span
                v-if="!collapsed && mail.unreadTotal.value > 0"
                class="nav-badge"
              >
                {{ mail.unreadTotal.value }}
              </span>
            </button>
          </div>

          <button
            v-else
            type="button"
            class="nav-item"
            :data-nav-key="`folder-${item.folder}`"
            :data-testid="`folder-${item.folder}`"
            :data-active="view === 'inbox' && !composeActive && mail.folder.value === item.folder"
            :title="collapsed ? item.label : undefined"
            @click="emit('select-folder', item.folder)"
          >
            <AppIcon :name="item.icon" />
            <span v-if="!collapsed" class="nav-label">{{ item.label }}</span>
          </button>
        </template>

        <button
          type="button"
          class="nav-item"
          data-nav-key="tab-outbound"
          data-testid="tab-outbound"
          :data-active="view === 'outbound' && !composeActive"
          :title="collapsed ? '已发送' : undefined"
          @click="emit('select-outbound')"
        >
          <AppIcon name="send" />
          <span v-if="!collapsed" class="nav-label">已发送</span>
        </button>
      </div>

      <!-- Catch-all address drawer inside sidebar -->
      <div v-if="mail.addresses.value.length > 0" ref="addressSectionRef" class="address-section">
        <template v-if="!collapsed">
          <div class="address-head-row">
            <button
              type="button"
              class="address-section-toggle"
              :aria-expanded="addressesSectionOpen"
              @click="addressesSectionOpen = !addressesSectionOpen"
            >
              <AppIcon
                name="chevronDown"
                class="section-chevron"
                :class="{ 'is-collapsed': !addressesSectionOpen }"
              />
              <span>收件地址 ({{ visibleAddresses.length }})</span>
            </button>
            <div class="address-head-actions">
              <button
                v-if="mail.address.value !== null"
                type="button"
                class="address-clear-mini"
                data-testid="address-clear"
                @click="clearAddress"
              >
                全部地址
              </button>
              <button
                type="button"
                class="address-modal-btn"
                data-testid="address-modal-open"
                title="查看全部收件地址"
                aria-label="查看全部收件地址"
                @click="openAddressManagerModal"
              >
                <AppIcon name="moreHorizontal" />
              </button>
            </div>
          </div>

          <div
            class="address-collapse"
            data-testid="address-collapse"
            :data-open="String(addressesSectionOpen)"
            :aria-hidden="!addressesSectionOpen"
          >
            <div class="address-collapse-inner">
              <div class="address-list-wrap">
                <div class="address-search-collapse" :data-open="String(chipsExpanded)">
                  <div class="address-search-collapse-inner">
                    <div class="address-search-box">
                      <AppIcon name="search" />
                      <input
                        v-model="addressSearch"
                        type="search"
                        class="address-search-input"
                        placeholder="筛选地址…"
                        aria-label="筛选收件地址"
                        data-testid="address-search"
                      />
                    </div>
                  </div>
                </div>

                <div class="address-list" :class="{ 'is-expanded': chipsExpanded }" data-testid="address-chips">
                  <template v-if="hasAddressSearch">
                    <button
                      v-for="entry in searchMatchedAddresses"
                      :key="entry.address"
                      type="button"
                      class="address-item"
                      :data-active="mail.address.value === entry.address"
                      :data-pinned="Boolean(entry.pinnedAt)"
                      :data-testid="`address-chip-${entry.address}`"
                      :title="entry.address"
                      @click="selectAddress(entry)"
                      @contextmenu.prevent="openAddressMenu(entry, $event)"
                    >
                      <span class="address-name m3-mono">{{ entry.address }}</span>
                      <AppIcon v-if="entry.pinnedAt" name="pin" class="address-pin-icon" />
                      <span class="address-count">{{ entry.count }}</span>
                    </button>

                    <p v-if="searchMatchedAddresses.length === 0" class="address-empty">
                      没有匹配的地址
                    </p>
                  </template>

                  <template v-else>
                    <button
                      v-for="entry in primaryChipSlice.shown"
                      :key="entry.address"
                      type="button"
                      class="address-item"
                      :data-active="mail.address.value === entry.address"
                      :data-pinned="Boolean(entry.pinnedAt)"
                      :data-testid="`address-chip-${entry.address}`"
                      :title="entry.address"
                      @click="selectAddress(entry)"
                      @contextmenu.prevent="openAddressMenu(entry, $event)"
                    >
                      <span class="address-name m3-mono">{{ entry.address }}</span>
                      <AppIcon v-if="entry.pinnedAt" name="pin" class="address-pin-icon" />
                      <span class="address-count">{{ entry.count }}</span>
                    </button>

                    <Transition :css="false" @enter="onExtraEnter" @leave="onExtraLeave">
                      <div v-if="chipsExpanded && extraAddresses.length > 0" class="address-extra-group">
                        <button
                          v-for="entry in extraAddresses"
                          :key="entry.address"
                          type="button"
                          class="address-item"
                          :data-active="mail.address.value === entry.address"
                          :data-pinned="Boolean(entry.pinnedAt)"
                          :data-testid="`address-chip-${entry.address}`"
                          :title="entry.address"
                          @click="selectAddress(entry)"
                          @contextmenu.prevent="openAddressMenu(entry, $event)"
                        >
                          <span class="address-name m3-mono">{{ entry.address }}</span>
                          <AppIcon v-if="entry.pinnedAt" name="pin" class="address-pin-icon" />
                          <span class="address-count">{{ entry.count }}</span>
                        </button>
                      </div>
                    </Transition>

                    <p v-if="visibleAddresses.length === 0" class="address-empty">
                      地址均已隐藏，点击右上角「···」管理
                    </p>
                  </template>
                </div>

                <button
                  v-if="showAddressMoreToggle"
                  type="button"
                  class="address-more-btn"
                  :data-testid="chipsExpanded ? 'address-chips-collapse' : 'address-chips-toggle'"
                  :aria-expanded="chipsExpanded"
                  @click="toggleAddressChips"
                >
                  <span>{{ chipsExpanded ? '收起' : `更多地址 (+${primaryChipSlice.hidden})` }}</span>
                  <AppIcon
                    name="chevronDown"
                    class="more-chevron"
                    :class="{ 'is-expanded': chipsExpanded }"
                  />
                </button>
              </div>
            </div>
          </div>
        </template>

        <div v-else ref="popoverWrapRef" class="collapsed-address-wrap">
          <button
            type="button"
            class="nav-item"
            :data-active="mail.address.value !== null || collapsedPopoverOpen"
            title="收件地址筛选"
            aria-label="收件地址筛选"
            @click="collapsedPopoverOpen = !collapsedPopoverOpen"
          >
            <AppIcon name="atSign" />
          </button>

          <Transition name="m3-popover">
            <div v-if="collapsedPopoverOpen" class="collapsed-address-popover">
              <div class="popover-head">
                <strong>收件地址 ({{ visibleAddresses.length }})</strong>
                <div class="address-head-actions">
                  <button
                    v-if="mail.address.value !== null"
                    type="button"
                    class="address-clear-mini"
                    data-testid="address-clear"
                    @click="clearAddress"
                  >
                    全部地址
                  </button>
                  <button
                    type="button"
                    class="address-modal-btn"
                    title="查看全部收件地址"
                    aria-label="查看全部收件地址"
                    @click="openAddressManagerModal"
                  >
                    <AppIcon name="moreHorizontal" />
                  </button>
                </div>
              </div>
              <div class="address-search-box">
                <AppIcon name="search" />
                <input
                  v-model="addressSearch"
                  type="search"
                  class="address-search-input"
                  placeholder="筛选地址…"
                  aria-label="筛选收件地址"
                />
              </div>
              <div class="popover-address-list">
                <button
                  v-for="entry in popoverAddresses"
                  :key="entry.address"
                  type="button"
                  class="address-item"
                  :data-active="mail.address.value === entry.address"
                  :data-pinned="Boolean(entry.pinnedAt)"
                  :data-testid="`address-chip-${entry.address}`"
                  :title="entry.address"
                  @click="selectAddress(entry)"
                  @contextmenu.prevent="openAddressMenu(entry, $event)"
                >
                  <span class="address-name m3-mono">{{ entry.address }}</span>
                  <AppIcon v-if="entry.pinnedAt" name="pin" class="address-pin-icon" />
                  <span class="address-count">{{ entry.count }}</span>
                </button>
              </div>
            </div>
          </Transition>
        </div>
      </div>

      <div class="nav-divider" aria-hidden="true"></div>

      <div class="nav-group">
        <button
          type="button"
          class="nav-item"
          data-nav-key="tab-domains"
          data-testid="tab-domains"
          :data-active="view === 'domains' && !composeActive"
          :title="collapsed ? '域名' : undefined"
          @click="emit('select-domains')"
        >
          <AppIcon name="globe" />
          <span v-if="!collapsed" class="nav-label">域名</span>
        </button>

        <button
          type="button"
          class="nav-item"
          data-nav-key="tab-identities"
          data-testid="tab-identities"
          :data-active="view === 'identities' && !composeActive"
          :title="collapsed ? '发件身份' : undefined"
          @click="emit('select-identities')"
        >
          <AppIcon name="identity" />
          <span v-if="!collapsed" class="nav-label">发件身份</span>
        </button>

        <button
          type="button"
          class="nav-item"
          data-nav-key="tab-settings"
          data-testid="tab-settings"
          :data-active="view === 'settings' && !composeActive"
          :title="collapsed ? '设置' : undefined"
          @click="emit('select-settings')"
        >
          <AppIcon name="settings" />
          <span v-if="!collapsed" class="nav-label">设置</span>
        </button>
      </div>
    </nav>

    <div class="sidebar-footer">
      <SyncStatus
        mode="compact"
        :visible="windowFocused"
        :collapsed="collapsed"
        @open-domains="emit('select-domains')"
        @open-credentials="emit('open-credentials')"
      />
    </div>

    <div
      class="resize-handle"
      data-testid="sidebar-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整侧栏宽度，双击折叠或展开"
      @pointerdown="onResizeStart"
      @dblclick="onResizeDoubleClick"
    ></div>

    <AddressManagerModal
      :open="addressManagerOpen"
      :get-origin-rect="getAddressModalOriginRect"
      :addresses="mail.addresses.value"
      :active-address="mail.address.value"
      @close="addressManagerOpen = false"
      @select="selectAddress"
      @toggle-pin="togglePinAddress"
      @toggle-hide="toggleHideAddress"
      @context-menu="openAddressMenu"
    />
  </aside>
</template>

<style scoped>
.sidebar {
  position: relative;
  z-index: 20;
  display: flex;
  flex-direction: column;
  flex: none;
  width: 224px;
  height: 100%;
  padding: 12px 0 12px;
  border-inline-end: 1px solid var(--md-glass-border, var(--md-hairline));
  background: var(--md-sidebar-bg);
  backdrop-filter: var(--md-glass-filter, none);
  transition: width var(--md-motion-sidebar-duration) var(--md-motion-emphasized);
}

.sidebar.is-resizing {
  transition: none;
}

.sidebar.is-collapsed {
  width: 68px;
}

.resize-handle {
  position: absolute;
  top: 0;
  right: -3px;
  bottom: 0;
  z-index: 30;
  width: 6px;
  cursor: col-resize;
  touch-action: none;
}

.resize-handle::after {
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 2px;
  width: 2px;
  border-radius: 9999px;
  background: transparent;
  content: '';
  transition: background-color 150ms ease;
}

.resize-handle:hover::after,
.sidebar.is-resizing .resize-handle::after {
  background: color-mix(in srgb, var(--md-primary) 55%, transparent);
}

.sidebar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 12px;
  min-height: 40px;
}

.sidebar.is-collapsed .sidebar-top {
  justify-content: center;
  padding: 0 8px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.brand-mark {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: linear-gradient(135deg, #0b57d0, #1a73e8);
  color: #ffffff;
  box-shadow: 0 2px 6px rgba(11, 87, 208, 0.28);
}

.brand-mark .app-icon {
  width: 18px;
  height: 18px;
}

.brand-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.compose-wrap {
  padding: 12px 12px 8px;
}

.sidebar.is-collapsed .compose-wrap {
  padding: 10px 10px 8px;
}

.compose-fab {
  width: 100%;
  min-height: 42px;
  padding: 0 16px;
  border-radius: var(--md-radius-pill);
  background: var(--md-primary-container);
  color: var(--md-on-primary-container);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
}

.sidebar.is-collapsed .compose-fab {
  padding: 0;
  width: 48px;
  margin-inline: auto;
}

.nav-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 10px;
}

.nav-pill {
  position: absolute;
  top: 0;
  left: 10px;
  right: 10px;
  z-index: 0;
  border-radius: var(--md-radius-pill);
  background: var(--md-primary-container);
  pointer-events: none;
  transition:
    transform var(--md-motion-pill-duration) var(--md-motion-emphasized),
    height var(--md-motion-pill-duration) var(--md-motion-emphasized),
    opacity 150ms ease;
}

.nav-group {
  position: relative;
  z-index: 1;
  display: grid;
  gap: 2px;
}

.nav-item-wrap {
  display: block;
}

.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 0 12px;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.sidebar.is-collapsed .nav-item {
  justify-content: center;
  padding: 0;
}

.nav-item .app-icon {
  width: 18px;
  height: 18px;
}

.nav-item:hover {
  background: color-mix(in srgb, var(--md-text-primary) 6%, transparent);
}

.nav-item[data-active='true'] {
  color: var(--md-on-primary-container);
}

.nav-item[data-active='true']:hover {
  background: transparent;
}

.nav-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.nav-badge {
  padding: 1px 7px;
  border-radius: var(--md-radius-pill);
  background: color-mix(in srgb, var(--md-primary) 16%, transparent);
  color: var(--md-primary);
  font-size: 11px;
  font-weight: 700;
}

.nav-divider {
  margin: 10px 6px;
  border-top: 1px solid var(--md-hairline);
}

.address-section {
  position: relative;
  z-index: 1;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--md-hairline);
}

.address-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 0 4px;
}

.address-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.address-modal-btn {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--md-text-muted);
  cursor: pointer;
  transition: background-color var(--md-motion-state), color var(--md-motion-state);
}

.address-modal-btn .app-icon {
  width: 15px;
  height: 15px;
}

.address-modal-btn:hover {
  background: color-mix(in srgb, var(--md-text-primary) 7%, transparent);
  color: var(--md-text-primary);
}

.address-section-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 4px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--md-text-muted);
  font-size: 11px;
  font-weight: 650;
  cursor: pointer;
}

.address-section-toggle .app-icon {
  width: 14px;
  height: 14px;
  transition: transform 220ms var(--md-motion-emphasized);
}

.section-chevron.is-collapsed {
  transform: rotate(-90deg);
}

.address-clear-mini {
  padding: 2px 7px;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: transparent;
  color: var(--md-primary);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.address-clear-mini:hover {
  background: color-mix(in srgb, var(--md-primary) 10%, transparent);
}

.address-collapse,
.address-search-collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition:
    grid-template-rows 200ms var(--md-motion-exit),
    opacity 160ms var(--md-motion-exit),
    visibility 0ms linear 200ms;
}

.address-collapse[data-open='true'],
.address-search-collapse[data-open='true'] {
  grid-template-rows: 1fr;
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transition:
    grid-template-rows 240ms var(--md-motion-emphasized),
    opacity 200ms var(--md-motion-emphasized),
    visibility 0ms linear 0ms;
}

.address-collapse-inner,
.address-search-collapse-inner {
  overflow: hidden;
  min-height: 0;
}

.address-list-wrap {
  margin-top: 4px;
}

.address-search-box {
  position: relative;
  margin: 4px 2px 6px;
}

.address-search-box .app-icon {
  position: absolute;
  left: 9px;
  top: 50%;
  width: 13px;
  height: 13px;
  transform: translateY(-50%);
  color: var(--md-text-muted);
  pointer-events: none;
}

.address-search-input {
  width: 100%;
  min-height: 28px;
  padding: 4px 8px 4px 27px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-low);
  font-size: 12px;
}

.address-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  max-height: 140px;
  overflow-y: auto;
  overflow-x: hidden;
  transition: max-height 240ms var(--md-motion-emphasized);
}

.address-list.is-expanded {
  max-height: 240px;
}

.address-extra-group {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
}

.address-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  min-height: 28px;
  padding: 3px 10px;
  border: 1px solid transparent;
  border-radius: var(--md-radius-input);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 12px;
  text-align: left;
  overflow: hidden;
  cursor: pointer;
  transition:
    background-color var(--md-motion-state),
    border-color var(--md-motion-state),
    color var(--md-motion-state);
}

.address-item:hover {
  background: var(--md-surface-container-low);
}

.address-item[data-pinned='true'] {
  border-color: var(--md-pin-border);
  background: var(--md-pin-bg);
}

.address-item[data-active='true'] {
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
  font-weight: 650;
}

.address-pin-icon {
  flex: none;
  width: 12px;
  height: 12px;
  color: var(--md-pin-accent);
}

.address-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.address-count {
  flex: none;
  padding: 0 5px;
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container);
  color: var(--md-text-muted);
  font-size: 11px;
}

.address-more-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  margin-top: 4px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--md-radius-input);
  background: transparent;
  color: var(--md-primary);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.more-chevron {
  width: 14px;
  height: 14px;
  flex: none;
  transition: transform 220ms var(--md-motion-emphasized);
}

.more-chevron.is-expanded {
  transform: rotate(180deg);
}

.address-more-btn:hover {
  background: color-mix(in srgb, var(--md-primary) 8%, transparent);
}

.address-empty {
  margin: 4px 8px;
  color: var(--md-text-muted);
  font-size: 12px;
}

.collapsed-address-wrap {
  position: relative;
}

.collapsed-address-popover {
  position: fixed;
  left: 76px;
  bottom: 84px;
  z-index: 50;
  width: 260px;
  padding: 12px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-panel);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, none);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22);
}

.popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
  font-size: 12px;
}

.popover-address-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  max-height: 240px;
  overflow-y: auto;
  overflow-x: hidden;
}

.sidebar-footer {
  padding: 8px 10px 0;
}

.sidebar.is-collapsed .sidebar-footer {
  padding: 8px 6px 0;
}
</style>
