<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

export interface ThemeSelectOption {
  value: string | number
  label: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string | number
    options: ReadonlyArray<ThemeSelectOption>
    disabled?: boolean
    id?: string
    ariaLabel?: string
    size?: 'sm' | 'md'
    testId?: string
  }>(),
  {
    disabled: false,
    size: 'md',
  },
)

const emit = defineEmits<{
  (event: 'update:modelValue', value: string | number): void
  (event: 'change', value: string | number): void
}>()

const open = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const activeIndex = ref(0)
const menuStyle = ref<Record<string, string>>({})

const selectedIndex = computed(() =>
  Math.max(
    0,
    props.options.findIndex((option) => option.value === props.modelValue),
  ),
)

const currentLabel = computed(
  () => props.options.find((option) => option.value === props.modelValue)?.label ?? String(props.modelValue),
)

function positionMenu(): void {
  const trigger = triggerRef.value
  const menu = menuRef.value
  if (trigger === null || menu === null) return

  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 820
  const gap = 6
  const margin = 8

  const minWidth = Math.max(rect.width, 136)
  const measuredWidth = Math.max(minWidth, menu.offsetWidth || minWidth)
  const measuredHeight = menu.offsetHeight || Math.min(props.options.length * 36 + 12, 260)

  const spaceBelow = vh - rect.bottom - margin
  const spaceAbove = rect.top - margin
  const openUpward = spaceBelow < measuredHeight + gap && spaceAbove > spaceBelow

  const top = openUpward
    ? Math.max(margin, rect.top - measuredHeight - gap)
    : Math.min(vh - measuredHeight - margin, rect.bottom + gap)

  const left = Math.max(margin, Math.min(rect.left, vw - measuredWidth - margin))

  menuStyle.value = {
    top: `${Math.round(top)}px`,
    left: `${Math.round(left)}px`,
    minWidth: `${Math.round(minWidth)}px`,
    transformOrigin: openUpward ? 'bottom center' : 'top center',
  }
}

async function openMenu(): Promise<void> {
  if (props.disabled || props.options.length === 0) return
  activeIndex.value = selectedIndex.value
  open.value = true
  await nextTick()
  positionMenu()
}

function closeMenu(): void {
  open.value = false
}

function toggleMenu(): void {
  if (open.value) closeMenu()
  else void openMenu()
}

function selectOption(option: ThemeSelectOption): void {
  closeMenu()
  if (option.value !== props.modelValue) {
    emit('update:modelValue', option.value)
    emit('change', option.value)
  }
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (props.disabled) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!open.value) {
      void openMenu()
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : -1
    const count = props.options.length
    if (count > 0) {
      activeIndex.value = (activeIndex.value + step + count) % count
    }
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    if (!open.value) {
      void openMenu()
      return
    }
    const chosen = props.options[activeIndex.value]
    if (chosen) selectOption(chosen)
    return
  }
  if (event.key === 'Escape' && open.value) {
    event.preventDefault()
    closeMenu()
  }
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    closeMenu()
    triggerRef.value?.focus()
  }
}

function onDocumentPointerDown(event: Event): void {
  if (!open.value) return
  const target = event.target as Node | null
  if (target !== null && (triggerRef.value?.contains(target) || menuRef.value?.contains(target))) {
    return
  }
  closeMenu()
}

function onViewportChange(): void {
  if (open.value) closeMenu()
}

function attachListeners(): void {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
}

function detachListeners(): void {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
}

watch(open, (isOpen) => {
  if (isOpen) attachListeners()
  else detachListeners()
})

onBeforeUnmount(detachListeners)
</script>

<template>
  <button
    :id="id"
    ref="triggerRef"
    type="button"
    class="theme-select-trigger"
    :class="`theme-select--${size}`"
    :data-testid="testId"
    :data-value="String(modelValue)"
    :data-open="open"
    :aria-label="ariaLabel"
    :aria-expanded="open"
    aria-haspopup="listbox"
    role="combobox"
    :disabled="disabled"
    @click="toggleMenu"
    @keydown="onTriggerKeydown"
  >
    <span class="theme-select-label">{{ currentLabel }}</span>
    <AppIcon name="chevronDown" class="theme-select-arrow" />
  </button>

  <Teleport to="body">
    <Transition name="m3-popover">
      <div
        v-if="open"
        ref="menuRef"
        class="theme-select-menu"
        role="listbox"
        :aria-label="ariaLabel"
        :style="menuStyle"
        @contextmenu.prevent
      >
        <button
          v-for="(option, index) in options"
          :key="String(option.value)"
          type="button"
          class="theme-select-option"
          role="option"
          :aria-selected="option.value === modelValue"
          :data-selected="option.value === modelValue"
          :data-active="index === activeIndex"
          :data-option-value="String(option.value)"
          @mouseenter="activeIndex = index"
          @click="selectOption(option)"
        >
          <span class="option-text">{{ option.label }}</span>
          <AppIcon v-if="option.value === modelValue" name="check" class="option-check" />
        </button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.theme-select-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 112px;
  min-height: 36px;
  padding: 6px 12px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container);
  color: var(--md-text-primary);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

.theme-select-trigger.theme-select--sm {
  min-width: 82px;
  min-height: 28px;
  padding: 2px 10px;
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-low);
  font-size: 12px;
}

.theme-select-trigger:hover:not(:disabled) {
  background: var(--md-surface-container-high);
}

.theme-select-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.theme-select-arrow {
  width: 15px;
  height: 15px;
  color: var(--md-text-muted);
  transition: transform var(--md-motion-state);
}

.theme-select-trigger[data-open='true'] .theme-select-arrow {
  transform: rotate(180deg);
}

.theme-select-menu {
  position: fixed;
  z-index: 1200;
  display: grid;
  gap: 2px;
  max-height: 260px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-panel);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, blur(18px));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
}

.theme-select-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 32px;
  padding: 6px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--md-text-primary);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.theme-select-option[data-active='true'],
.theme-select-option:hover {
  background: color-mix(in srgb, var(--md-text-primary) 7%, transparent);
}

.theme-select-option[data-selected='true'] {
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
  font-weight: 600;
}

.option-text {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
}

.option-check {
  width: 15px;
  height: 15px;
  flex: none;
}
</style>
