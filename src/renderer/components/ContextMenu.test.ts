// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import ContextMenu from './ContextMenu.vue'
import { closeContextMenu, openContextMenu } from '../stores/context-menu'

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

let cleanup: (() => void) | null = null

afterEach(() => {
  closeContextMenu()
  cleanup?.()
  cleanup = null
  document.body.innerHTML = ''
})

async function mountMenu() {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () => h(ContextMenu),
  })
  app.mount(root)
  await flush()
  cleanup = () => {
    app.unmount()
    root.remove()
  }
}

describe('ContextMenu', () => {
  it('opens at cursor, invokes action, and closes', async () => {
    await mountMenu()
    const onOpen = vi.fn()
    const onDelete = vi.fn()

    openContextMenu(new MouseEvent('contextmenu', { clientX: 120, clientY: 160 }), [
      { label: '打开邮件', icon: 'mailOpen', action: onOpen },
      { type: 'divider' },
      { label: '删除身份', icon: 'trash', danger: true, action: onDelete },
    ])
    await flush()

    const menu = document.body.querySelector('[data-testid="context-menu"]')
    expect(menu).not.toBeNull()
    expect(document.body.querySelectorAll('[role="separator"]')).toHaveLength(1)

    const dangerBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('删除身份'),
    ) as HTMLButtonElement
    expect(dangerBtn.dataset['danger']).toBe('true')

    const openBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('打开邮件'),
    ) as HTMLButtonElement
    openBtn.click()
    await flush()

    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[data-testid="context-menu"]:not(.m3-popover-leave-active)')).toBeNull()
  })

  it('opens submenu on hover/arrow and invokes submenu action', async () => {
    await mountMenu()
    const onCopySubject = vi.fn()

    openContextMenu(new MouseEvent('contextmenu', { clientX: 80, clientY: 80 }), [
      {
        label: '复制',
        icon: 'copy',
        children: [
          { label: '复制发件人地址', action: vi.fn() },
          { label: '复制邮件主题', action: onCopySubject },
        ],
      },
    ])
    await flush()

    const parentItem = document.body.querySelector('[role="menuitem"][aria-haspopup="menu"]') as HTMLButtonElement
    parentItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    await flush()

    const submenu = document.body.querySelector('[data-testid="context-submenu"]')
    expect(submenu).not.toBeNull()

    const copySubjectBtn = Array.from(submenu!.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('复制邮件主题'),
    ) as HTMLButtonElement
    copySubjectBtn.click()
    await flush()

    expect(onCopySubject).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[data-testid="context-menu"]:not(.m3-popover-leave-active)')).toBeNull()
  })

  it('closes on Escape and outside pointerdown', async () => {
    await mountMenu()

    openContextMenu(new MouseEvent('contextmenu', { clientX: 50, clientY: 50 }), [
      { label: '刷新', action: vi.fn() },
    ])
    await flush()
    expect(document.body.querySelector('[data-testid="context-menu"]:not(.m3-popover-leave-active)')).not.toBeNull()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.body.querySelector('[data-testid="context-menu"]:not(.m3-popover-leave-active)')).toBeNull()

    openContextMenu(new MouseEvent('contextmenu', { clientX: 50, clientY: 50 }), [
      { label: '刷新', action: vi.fn() },
    ])
    await flush()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flush()
    expect(document.body.querySelector('[data-testid="context-menu"]:not(.m3-popover-leave-active)')).toBeNull()
  })
})
