import { shallowRef, ref, readonly } from 'vue'
import type AppIcon from '../components/AppIcon.vue'

export type ContextMenuIcon = InstanceType<typeof AppIcon>['$props']['name']

export type ContextMenuItem =
  | {
      type: 'divider'
    }
  | {
      type?: 'item' | undefined
      label: string
      icon?: ContextMenuIcon | undefined
      danger?: boolean | undefined
      disabled?: boolean | undefined
      action?: (() => unknown) | undefined
      children?: readonly ContextMenuItem[] | undefined
    }

interface ContextMenuState {
  open: boolean
  x: number
  y: number
  items: readonly ContextMenuItem[]
}

const state = shallowRef<ContextMenuState>({
  open: false,
  x: 0,
  y: 0,
  items: [],
})

const toastMessage = ref<string | null>(null)
let toastTimer: ReturnType<typeof setTimeout> | null = null

export function openContextMenu(event: MouseEvent, items: readonly ContextMenuItem[]): void {
  event.preventDefault()
  event.stopPropagation()
  state.value = {
    open: true,
    x: event.clientX,
    y: event.clientY,
    items,
  }
}

export function closeContextMenu(): void {
  if (!state.value.open) return
  state.value = {
    open: false,
    x: 0,
    y: 0,
    items: [],
  }
}

export function showToast(message: string): void {
  toastMessage.value = message
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastMessage.value = null
    toastTimer = null
  }, 1800)
}

export async function copyText(text: string, feedback: string): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    }
    showToast(feedback)
  } catch {
    showToast('复制失败')
  }
}

export function useContextMenu() {
  return {
    state: state as Readonly<typeof state>,
    toastMessage: readonly(toastMessage),
    openContextMenu,
    closeContextMenu,
    showToast,
    copyText,
  }
}
