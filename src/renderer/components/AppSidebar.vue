<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MailFolder } from '../../shared/schemas/mail'
import AppIcon from './AppIcon.vue'
import SyncStatus from './SyncStatus.vue'
import { FOLDER_TABS, SIDEBAR_ADDRESS_LIMIT, visibleChips } from './mail-list-format'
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

function readSidebarCollapsed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

const mail = useMail()
const collapsed = ref(readSidebarCollapsed())
const addressesSectionOpen = ref(true)
const chipsExpanded = ref(false)
const addressSearch = ref('')
const collapsedPopoverOpen = ref(false)

const navRef = ref<HTMLElement | null>(null)
const popoverWrapRef = ref<HTMLElement | null>(null)
const pillTop = ref(0)
const pillHeight = ref(0)
const pillVisible = ref(false)
let resizeObserver: ResizeObserver | null = null

const folderNavItems = FOLDER_TABS

const activeNavKey = computed<string | null>(() => {
  if (props.composeActive) return null
  if (props.view === 'inbox') return `folder-${mail.folder.value}`
  return `tab-${props.view}`
})

const chipSlice = computed(() =>
  visibleChips(mail.addresses.value, mail.address.value, chipsExpanded.value, SIDEBAR_ADDRESS_LIMIT),
)

const displayedAddresses = computed(() => {
  if (!chipsExpanded.value) return chipSlice.value.shown
  const keyword = addressSearch.value.trim().toLowerCase()
  if (keyword.length === 0) return mail.addresses.value
  return mail.addresses.value.filter((entry) => entry.address.toLowerCase().includes(keyword))
})

const popoverAddresses = computed(() => {
  const keyword = addressSearch.value.trim().toLowerCase()
  if (keyword.length === 0) return mail.addresses.value
  return mail.addresses.value.filter((entry) => entry.address.toLowerCase().includes(keyword))
})

function toggleCollapsed(): void {
  collapsed.value = !collapsed.value
  collapsedPopoverOpen.value = false
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, String(collapsed.value))
  } catch {
    // Ignore storage unavailability.
  }
}

function selectAddress(entry: AddressEntry): void {
  mail.setAddress(mail.address.value === entry.address ? null : entry.address)
  void mail.refresh()
  if (collapsed.value) collapsedPopoverOpen.value = false
}

function clearAddress(): void {
  mail.setAddress(null)
  void mail.refresh()
  if (collapsed.value) collapsedPopoverOpen.value = false
}

function expandAllAddresses(): void {
  chipsExpanded.value = true
}

function collapseAddresses(): void {
  chipsExpanded.value = false
  addressSearch.value = ''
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
  [activeNavKey, collapsed, addressesSectionOpen, chipsExpanded, () => mail.addresses.value.length],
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
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('resize', updatePillPosition)
  window.removeEventListener('keydown', onSidebarKeydown)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})
</script>

<template>
  <aside
    class="sidebar"
    :class="{ 'is-collapsed': collapsed }"
    :data-collapsed="collapsed"
    aria-label="主导航"
  >
    <div class="sidebar-top">
      <div class="brand" :title="collapsed ? 'Resend Local Mail' : undefined">
        <span class="brand-mark" aria-hidden="true">
          <AppIcon name="mail" />
        </span>
        <span v-if="!collapsed" class="brand-name">Resend Local Mail</span>
      </div>
      <button
        type="button"
        class="collapse-btn m3-button m3-button--text"
        :aria-label="collapsed ? '展开侧栏' : '折叠侧栏'"
        :title="collapsed ? '展开侧栏' : '折叠侧栏'"
        data-testid="sidebar-toggle"
        @click="toggleCollapsed"
      >
        <AppIcon :name="collapsed ? 'chevronRight' : 'sidebar'" />
      </button>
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
      <div v-if="mail.addresses.value.length > 0" class="address-section">
        <template v-if="!collapsed">
          <div class="address-head-row">
            <button
              type="button"
              class="address-section-toggle"
              :aria-expanded="addressesSectionOpen"
              @click="addressesSectionOpen = !addressesSectionOpen"
            >
              <AppIcon :name="addressesSectionOpen ? 'chevronDown' : 'chevronRight'" />
              <span>收件地址 ({{ mail.addresses.value.length }})</span>
            </button>
            <button
              v-if="mail.address.value !== null"
              type="button"
              class="address-clear-mini"
              data-testid="address-clear"
              @click="clearAddress"
            >
              全部地址
            </button>
          </div>

          <div v-if="addressesSectionOpen" class="address-list-wrap m3-fade-in">
            <div v-if="chipsExpanded" class="address-search-box">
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

            <div class="address-list" data-testid="address-chips">
              <button
                v-for="entry in displayedAddresses"
                :key="entry.address"
                type="button"
                class="address-item"
                :data-active="mail.address.value === entry.address"
                :data-testid="`address-chip-${entry.address}`"
                :title="entry.address"
                @click="selectAddress(entry)"
              >
                <span class="address-name m3-mono">{{ entry.address }}</span>
                <span class="address-count">{{ entry.count }}</span>
              </button>

              <p v-if="displayedAddresses.length === 0" class="address-empty">
                没有匹配的地址
              </p>
            </div>

            <button
              v-if="chipSlice.toggleLabel !== null"
              type="button"
              class="address-more-btn"
              data-testid="address-chips-toggle"
              @click="expandAllAddresses"
            >
              更多地址 (+{{ chipSlice.hidden }})
            </button>
            <button
              v-else-if="chipsExpanded && mail.addresses.value.length > SIDEBAR_ADDRESS_LIMIT"
              type="button"
              class="address-more-btn"
              data-testid="address-chips-collapse"
              @click="collapseAddresses"
            >
              收起
            </button>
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
                <strong>收件地址 ({{ mail.addresses.value.length }})</strong>
                <button
                  v-if="mail.address.value !== null"
                  type="button"
                  class="address-clear-mini"
                  data-testid="address-clear"
                  @click="clearAddress"
                >
                  全部地址
                </button>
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
                  :data-testid="`address-chip-${entry.address}`"
                  @click="selectAddress(entry)"
                >
                  <span class="address-name m3-mono">{{ entry.address }}</span>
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

.sidebar.is-collapsed {
  width: 68px;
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
  flex-direction: column;
  gap: 6px;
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

.collapse-btn {
  width: 32px;
  min-height: 32px;
  padding: 0;
  flex: none;
  color: var(--md-text-secondary);
}

.collapse-btn .app-icon {
  width: 17px;
  height: 17px;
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
  overflow-x: visible;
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
  gap: 2px;
  max-height: 220px;
  overflow-y: auto;
}

.address-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 3px 10px;
  border: 0;
  border-radius: var(--md-radius-input);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.address-item:hover {
  background: var(--md-surface-container-low);
}

.address-item[data-active='true'] {
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
  font-weight: 650;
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
  gap: 2px;
  max-height: 240px;
  overflow-y: auto;
}

.sidebar-footer {
  padding: 8px 10px 0;
}

.sidebar.is-collapsed .sidebar-footer {
  padding: 8px 6px 0;
}
</style>
