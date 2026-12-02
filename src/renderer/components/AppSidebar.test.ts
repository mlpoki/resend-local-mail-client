// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import AppSidebar from './AppSidebar.vue'

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

let cleanup: (() => void) | null = null

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('window', Object.assign(window, { api: undefined }))
})

afterEach(() => {
  cleanup?.()
  cleanup = null
  localStorage.clear()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function mountSidebar() {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () =>
      h(AppSidebar, {
        view: 'inbox',
        composeActive: false,
        windowFocused: true,
      }),
  })
  app.mount(root)
  await flush()
  cleanup = () => {
    app.unmount()
    root.remove()
  }
  return root
}

function dragEvent(type: string, clientX: number): Event {
  const evt = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })
  return evt
}

describe('AppSidebar resize and auto-collapse', () => {
  it('removes the legacy sidebar toggle button and persists dragged width within 180..340px', async () => {
    const root = await mountSidebar()
    expect(root.querySelector('[data-testid="sidebar-toggle"]')).toBeNull()

    const sidebar = root.querySelector('.sidebar') as HTMLElement
    const handle = root.querySelector('[data-testid="sidebar-resize-handle"]') as HTMLElement
    expect(handle).not.toBeNull()

    handle.dispatchEvent(dragEvent('pointerdown', 224))
    window.dispatchEvent(dragEvent('pointermove', 280))
    await flush()
    expect(sidebar.style.width).toBe('280px')

    window.dispatchEvent(dragEvent('pointermove', 500))
    await flush()
    expect(sidebar.style.width).toBe('340px')

    window.dispatchEvent(dragEvent('pointerup', 500))
    await flush()
    expect(localStorage.getItem('sidebarWidth')).toBe('340')
    expect(localStorage.getItem('sidebarCollapsed')).toBe('false')
  })

  it('auto-collapses below 130px and expands above 110px without oscillation', async () => {
    const root = await mountSidebar()
    const sidebar = root.querySelector('.sidebar') as HTMLElement
    const handle = root.querySelector('[data-testid="sidebar-resize-handle"]') as HTMLElement

    handle.dispatchEvent(dragEvent('pointerdown', 224))
    window.dispatchEvent(dragEvent('pointermove', 120))
    await flush()
    expect(sidebar.dataset['collapsed']).toBe('true')

    window.dispatchEvent(dragEvent('pointerup', 120))
    expect(localStorage.getItem('sidebarCollapsed')).toBe('true')

    // Drag right from collapsed state across 110px (specifically inside 110..130px) without collapsing back.
    handle.dispatchEvent(dragEvent('pointerdown', 68))
    window.dispatchEvent(dragEvent('pointermove', 118))
    await flush()
    expect(sidebar.dataset['collapsed']).toBe('false')

    window.dispatchEvent(dragEvent('pointermove', 124))
    await flush()
    expect(sidebar.dataset['collapsed']).toBe('false')

    window.dispatchEvent(dragEvent('pointerup', 124))
    expect(localStorage.getItem('sidebarCollapsed')).toBe('false')
  })

  it('toggles collapse state on handle double click', async () => {
    const root = await mountSidebar()
    const sidebar = root.querySelector('.sidebar') as HTMLElement
    const handle = root.querySelector('[data-testid="sidebar-resize-handle"]') as HTMLElement

    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await flush()
    expect(sidebar.dataset['collapsed']).toBe('true')
    expect(localStorage.getItem('sidebarCollapsed')).toBe('true')

    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await flush()
    expect(sidebar.dataset['collapsed']).toBe('false')
    expect(localStorage.getItem('sidebarCollapsed')).toBe('false')
  })
})

describe('AppSidebar address section and more-addresses toggle', () => {
  it('animates address section collapse and flips chevron direction on expand/collapse', async () => {
    vi.resetModules()
    const addresses = Array.from({ length: 6 }, (_, i) => ({
      address: `addr${i + 1}@example.com`,
      count: i + 1,
      lastReceivedAt: '2026-12-01T10:00:00.000Z',
    }))
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          mail: {
            list: vi.fn(async () => ({
              ok: true,
              data: { rows: [], nextCursor: null, total: 0, unreadTotal: 0 },
            })),
          },
          address: {
            list: vi.fn(async () => ({ ok: true, data: addresses })),
          },
        },
      }),
    )

    const { useMail } = await import('../stores/mail')
    const mail = useMail()
    await mail.refreshAddresses()

    const { default: Sidebar } = await import('./AppSidebar.vue')
    const root = document.createElement('div')
    document.body.appendChild(root)
    const app = createApp({
      render: () =>
        h(Sidebar, {
          view: 'inbox',
          composeActive: false,
          windowFocused: true,
        }),
    })
    app.mount(root)
    await flush()
    cleanup = () => {
      app.unmount()
      root.remove()
    }

    const sectionToggle = root.querySelector('.address-section-toggle') as HTMLButtonElement
    const sectionWrap = root.querySelector('[data-testid="address-collapse"]') as HTMLElement
    expect(sectionWrap).not.toBeNull()
    expect(sectionWrap.dataset['open']).toBe('true')
    expect(sectionToggle.querySelector('.section-chevron')?.classList.contains('is-collapsed')).toBe(false)

    sectionToggle.click()
    await flush()
    expect(sectionWrap.dataset['open']).toBe('false')
    expect(sectionToggle.querySelector('.section-chevron')?.classList.contains('is-collapsed')).toBe(true)

    sectionToggle.click()
    await flush()
    expect(sectionWrap.dataset['open']).toBe('true')

    const moreBtn = root.querySelector('[data-testid="address-chips-toggle"]') as HTMLButtonElement
    expect(moreBtn).not.toBeNull()
    expect(moreBtn.querySelector('.more-chevron')).not.toBeNull()
    expect(moreBtn.querySelector('.more-chevron')?.classList.contains('is-expanded')).toBe(false)
    expect(root.querySelectorAll('[data-testid^="address-chip-"]')).toHaveLength(4)

    moreBtn.click()
    await flush()
    expect(root.querySelectorAll('[data-testid^="address-chip-"]')).toHaveLength(6)
    const collapseBtn = root.querySelector('[data-testid="address-chips-collapse"]') as HTMLButtonElement
    expect(collapseBtn).not.toBeNull()
    expect(collapseBtn.querySelector('.more-chevron')?.classList.contains('is-expanded')).toBe(true)

    collapseBtn.click()
    await flush()
    expect(root.querySelectorAll('[data-testid^="address-chip-"]')).toHaveLength(4)
  })
})
