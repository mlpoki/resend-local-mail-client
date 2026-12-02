<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { useContextMenu, type ContextMenuItem } from '../stores/context-menu'

const { state, toastMessage, closeContextMenu } = useContextMenu()

const menuRef = ref<HTMLDivElement | null>(null)
const submenuRef = ref<HTMLDivElement | null>(null)
const menuStyle = ref<Record<string, string>>({})
const submenuStyle = ref<Record<string, string>>({})
const activeIndex = ref<number | null>(null)
const submenuIndex = ref<number | null>(null)
const submenuActiveIndex = ref<number | null>(null)

const activeSubmenuItems = computed<readonly ContextMenuItem[]>(() => {
  if (submenuIndex.value === null) return []
  const item = state.value.items[submenuIndex.value]
  if (!item || item.type === 'divider' || !item.children) return []
  return item.children
})

function isSelectable(item: ContextMenuItem | undefined): item is Extract<ContextMenuItem, { type?: 'item' | undefined }> {
  return item !== undefined && item.type !== 'divider' && !item.disabled
}

function nextSelectableIndex(items: readonly ContextMenuItem[], current: number | null, delta: 1 | -1): number | null {
  if (items.length === 0) return null
  let cursor = current === null ? (delta === 1 ? -1 : items.length) : current
  for (let step = 0; step < items.length; step += 1) {
    cursor = (cursor + delta + items.length) % items.length
    if (isSelectable(items[cursor])) return cursor
  }
  return null
}

function positionMainMenu(): void {
  const menu = menuRef.value
  if (menu === null) return
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 820
  const margin = 8
  const width = menu.offsetWidth || 200
  const height = menu.offsetHeight || 200
  const left = Math.max(margin, Math.min(state.value.x, vw - width - margin))
  const top = Math.max(margin, Math.min(state.value.y, vh - height - margin))
  menuStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
  }
}

async function openSubmenu(index: number, triggerEl?: HTMLElement | null): Promise<void> {
  const item = state.value.items[index]
  if (!item || item.type === 'divider' || !item.children?.length || item.disabled) {
    submenuIndex.value = null
    submenuActiveIndex.value = null
    return
  }
  submenuIndex.value = index
  submenuActiveIndex.value = null
  await nextTick()

  const menu = menuRef.value
  const sub = submenuRef.value
  if (menu === null || sub === null) return
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 820
  const margin = 8

  const parentEl =
    triggerEl ??
    menu.querySelector<HTMLElement>(`[data-menu-index="${String(index)}"]`) ??
    menu
  const parentRect = parentEl.getBoundingClientRect()
  const subWidth = sub.offsetWidth || 180
  const subHeight = sub.offsetHeight || 96

  const fitsRight = parentRect.right + 4 + subWidth <= vw - margin
  const left = fitsRight
    ? parentRect.right + 4
    : Math.max(margin, parentRect.left - subWidth - 4)
  const top = Math.max(margin, Math.min(parentRect.top - 4, vh - subHeight - margin))

  submenuStyle.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    transformOrigin: fitsRight ? 'top left' : 'top right',
  }
}

function onItemEnter(index: number, event: MouseEvent): void {
  const item = state.value.items[index]
  activeIndex.value = isSelectable(item) ? index : null
  if (item && item.type !== 'divider' && item.children?.length && !item.disabled) {
    void openSubmenu(index, event.currentTarget as HTMLElement)
  } else {
    submenuIndex.value = null
    submenuActiveIndex.value = null
  }
}

async function triggerItem(item: ContextMenuItem, index: number, event?: MouseEvent): Promise<void> {
  if (item.type === 'divider' || item.disabled) return
  if (item.children?.length) {
    await openSubmenu(index, event?.currentTarget as HTMLElement | undefined)
    return
  }
  closeContextMenu()
  if (item.action) {
    await item.action()
  }
}

function onDocumentPointerDown(event: Event): void {
  if (!state.value.open) return
  const target = event.target as Node | null
  if (target !== null && (menuRef.value?.contains(target) || submenuRef.value?.contains(target))) {
    return
  }
  closeContextMenu()
}

function onKeydown(event: KeyboardEvent): void {
  if (!state.value.open) return

  if (event.key === 'Escape') {
    event.preventDefault()
    closeContextMenu()
    return
  }

  if (submenuIndex.value !== null && activeSubmenuItems.value.length > 0) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      submenuActiveIndex.value = nextSelectableIndex(
        activeSubmenuItems.value,
        submenuActiveIndex.value,
        event.key === 'ArrowDown' ? 1 : -1,
      )
      return
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      submenuIndex.value = null
      submenuActiveIndex.value = null
      return
    }
    if (event.key === 'Enter' && submenuActiveIndex.value !== null) {
      event.preventDefault()
      const chosen = activeSubmenuItems.value[submenuActiveIndex.value]
      if (chosen) void triggerItem(chosen, submenuActiveIndex.value)
      return
    }
  }

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = nextSelectableIndex(
      state.value.items,
      activeIndex.value,
      event.key === 'ArrowDown' ? 1 : -1,
    )
    return
  }

  if (event.key === 'ArrowRight' && activeIndex.value !== null) {
    const item = state.value.items[activeIndex.value]
    if (item && item.type !== 'divider' && item.children?.length && !item.disabled) {
      event.preventDefault()
      void openSubmenu(activeIndex.value).then(() => {
        submenuActiveIndex.value = nextSelectableIndex(activeSubmenuItems.value, null, 1)
      })
    }
    return
  }

  if (event.key === 'Enter' && activeIndex.value !== null) {
    event.preventDefault()
    const item = state.value.items[activeIndex.value]
    if (item) void triggerItem(item, activeIndex.value)
  }
}

function onWindowDismiss(): void {
  if (state.value.open) closeContextMenu()
}

function attachListeners(): void {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('blur', onWindowDismiss)
  window.addEventListener('resize', onWindowDismiss)
  window.addEventListener('scroll', onWindowDismiss, true)
}

function detachListeners(): void {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('blur', onWindowDismiss)
  window.removeEventListener('resize', onWindowDismiss)
  window.removeEventListener('scroll', onWindowDismiss, true)
}

watch(
  () => [state.value.open, state.value.x, state.value.y] as const,
  async ([isOpen]) => {
    activeIndex.value = null
    submenuIndex.value = null
    submenuActiveIndex.value = null

    if (isOpen) {
      attachListeners()
      await nextTick()
      positionMainMenu()
    } else {
      detachListeners()
    }
  },
)

onBeforeUnmount(detachListeners)
</script>

<template>
  <Teleport to="body">
    <Transition name="m3-popover">
      <div
        v-if="state.open"
        ref="menuRef"
        class="context-menu"
        data-testid="context-menu"
        role="menu"
        :style="menuStyle"
        @contextmenu.prevent
      >
        <template v-for="(item, index) in state.items" :key="index">
          <div v-if="item.type === 'divider'" class="menu-divider" role="separator"></div>
          <button
            v-else
            type="button"
            class="menu-item"
            role="menuitem"
            :data-menu-index="index"
            :data-active="activeIndex === index"
            :data-danger="item.danger ? 'true' : undefined"
            :disabled="item.disabled"
            :aria-haspopup="item.children?.length ? 'menu' : undefined"
            :aria-expanded="item.children?.length ? submenuIndex === index : undefined"
            @mouseenter="onItemEnter(index, $event)"
            @click="triggerItem(item, index, $event)"
          >
            <span class="menu-icon-slot" aria-hidden="true">
              <AppIcon v-if="item.icon" :name="item.icon" class="menu-icon" />
            </span>
            <span class="menu-label">{{ item.label }}</span>
            <AppIcon v-if="item.children?.length" name="chevronRight" class="submenu-arrow" />
          </button>
        </template>
      </div>
    </Transition>

    <Transition name="m3-popover">
      <div
        v-if="state.open && activeSubmenuItems.length > 0"
        ref="submenuRef"
        class="context-menu context-submenu"
        data-testid="context-submenu"
        role="menu"
        :style="submenuStyle"
        @contextmenu.prevent
      >
        <template v-for="(sub, subIndex) in activeSubmenuItems" :key="subIndex">
          <div v-if="sub.type === 'divider'" class="menu-divider" role="separator"></div>
          <button
            v-else
            type="button"
            class="menu-item"
            role="menuitem"
            :data-active="submenuActiveIndex === subIndex"
            :data-danger="sub.danger ? 'true' : undefined"
            :disabled="sub.disabled"
            @mouseenter="submenuActiveIndex = isSelectable(sub) ? subIndex : null"
            @click="triggerItem(sub, subIndex)"
          >
            <span class="menu-icon-slot" aria-hidden="true">
              <AppIcon v-if="sub.icon" :name="sub.icon" class="menu-icon" />
            </span>
            <span class="menu-label">{{ sub.label }}</span>
          </button>
        </template>
      </div>
    </Transition>

    <Transition name="m3-popover">
      <div v-if="toastMessage !== null" class="context-toast" role="status" data-testid="context-toast">
        {{ toastMessage }}
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.context-menu {
  position: fixed;
  z-index: 1400;
  display: grid;
  gap: 2px;
  min-width: 184px;
  max-width: 280px;
  padding: 6px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-panel);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, blur(20px));
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.2);
  transform-origin: top left;
}

.context-submenu {
  z-index: 1410;
  min-width: 168px;
}

.menu-divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--md-hairline);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 32px;
  padding: 5px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--md-text-primary);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.menu-item:hover:not(:disabled),
.menu-item[data-active='true']:not(:disabled) {
  background: color-mix(in srgb, var(--md-text-primary) 7%, transparent);
}

.menu-item[data-danger='true'] {
  color: var(--md-danger-text);
}

.menu-item[data-danger='true']:hover:not(:disabled),
.menu-item[data-danger='true'][data-active='true']:not(:disabled) {
  background: color-mix(in srgb, var(--md-danger-bg) 72%, transparent);
}

.menu-icon-slot {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  flex: none;
  color: var(--md-text-secondary);
}

.menu-item[data-danger='true'] .menu-icon-slot {
  color: inherit;
}

.menu-icon {
  width: 15px;
  height: 15px;
}

.menu-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.submenu-arrow {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--md-text-muted);
}

.context-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 1500;
  transform: translateX(-50%);
  padding: 8px 16px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-pill);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, blur(16px));
  color: var(--md-text-primary);
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  pointer-events: none;
}
</style>
