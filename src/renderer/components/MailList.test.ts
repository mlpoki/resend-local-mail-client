// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import type { MailListRow } from '../../shared/schemas/mail-types'
import { closeContextMenu } from '../stores/context-menu'

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function makeMail(index: number): MailListRow {
  return {
    id: `m-${index}`,
    from: `sender${index}@example.com`,
    subject: `Subject ${index}`,
    snippet: `Snippet ${index}`,
    receivedAt: '2026-12-01T10:00:00.000Z',
    isRead: false,
    isStarred: false,
    isArchived: false,
    syncStatus: 'complete',
  }
}

let cleanup: (() => void) | null = null

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  closeContextMenu()
  cleanup?.()
  cleanup = null
  delete (window as { api?: unknown }).api
  document.body.innerHTML = ''
})

async function mountMailList() {
  vi.resetModules()
  const rows = Array.from({ length: 20 }, (_, i) => makeMail(i + 1))
  const list = vi.fn(async (input: { limit?: number; cursor?: string }) => {
    const limit = input.limit ?? 10
    const start = input.cursor ? Number(input.cursor) : 0
    const slice = rows.slice(start, start + limit)
    const nextCursor = start + limit < rows.length ? String(start + limit) : null
    return {
      ok: true as const,
      data: {
        rows: slice,
        nextCursor,
        total: rows.length,
        unreadTotal: rows.length,
      },
    }
  })
  const permanentDelete = vi.fn(async ({ id }: { id: string }) => {
    rows.splice(rows.findIndex((row) => row.id === id), 1)
    return { ok: true, data: { filesDeleted: 0 } }
  })
  const addresses = vi.fn(async () => ({ ok: true as const, data: [] }))
  const setFlags = vi.fn(async () => ({ ok: true as const, data: rows[0] }))

  Object.assign(window, {
    api: {
      mail: { list, setFlags, permanentDelete },
      address: { list: addresses },
    },
  })

  const { default: MailList } = await import('./MailList.vue')
  const { default: ContextMenu } = await import('./ContextMenu.vue')

  const scroller = document.createElement('div')
  scroller.className = 'shell-scroll'
  Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
  scroller.scrollTop = 180
  const scrollToSpy = vi.fn()
  scroller.scrollTo = scrollToSpy
  document.body.appendChild(scroller)

  const onReply = vi.fn()
  const app = createApp({
    render: () => [h(MailList, { onReply }), h(ContextMenu)],
  })
  app.mount(scroller)
  await flush()

  cleanup = () => {
    app.unmount()
    scroller.remove()
  }

  return { scroller, scrollToSpy, onReply, permanentDelete }
}

describe('MailList pagination, back-to-top and context menu', () => {
  it('does not auto-scroll to top on pagination and toggles back-to-top at 30% scroll', async () => {
    const { scroller, scrollToSpy } = await mountMailList()

    // 180 / (1000 - 400) = 0.30 -> visible
    scroller.dispatchEvent(new Event('scroll'))
    await flush()
    const backBtn = document.body.querySelector('[data-testid="mail-back-to-top"]') as HTMLButtonElement
    expect(backBtn).not.toBeNull()

    // Below 30% -> hidden
    scroller.scrollTop = 100
    scroller.dispatchEvent(new Event('scroll'))
    await flush()
    expect(document.body.querySelector('[data-testid="mail-back-to-top"]:not(.back-to-top-fade-leave-active)')).toBeNull()

    // Paginate next -> does not scrollTo top
    const nextBtn = scroller.querySelector('[data-testid="mail-page-next"]') as HTMLButtonElement
    nextBtn.click()
    await flush()
    expect(scrollToSpy).not.toHaveBeenCalled()

    // Scroll back >= 30% and click back-to-top
    scroller.scrollTop = 300
    scroller.dispatchEvent(new Event('scroll'))
    await flush()
    const visibleBackBtn = document.body.querySelector('[data-testid="mail-back-to-top"]:not(.back-to-top-fade-leave-active)') as HTMLButtonElement
    visibleBackBtn.click()
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
  })

  it.each(['inbox', 'unread', 'starred', 'archived', 'trash'] as const)(
    'confirms row and menu deletion in %s', async (folder) => {
      HTMLDialogElement.prototype.showModal = function () { this.open = true }
      const { scroller, permanentDelete } = await mountMailList()
      const store = (await import('../stores/mail')).useMail()
      store.setFolder(folder)
      await store.refresh()
      await flush()
      scroller.querySelector<HTMLButtonElement>('[data-testid="permanent-delete-m-1"]')!.click()
      await flush()
      const dialog = document.querySelector<HTMLDialogElement>('[data-testid="permanent-delete-dialog"]')!
      expect(dialog.textContent).toContain('将彻底删除这封邮件及其本地附件')
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      await flush()
      expect(document.querySelector('[data-testid="permanent-delete-dialog"]')).toBeNull()
      expect(permanentDelete).not.toHaveBeenCalled()

      scroller.querySelector('[data-testid="mail-row"]')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      )
      await flush()
      const menu = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      menu.find((item) => item.textContent?.includes('彻底删除'))!.click()
      await flush()
      expect(permanentDelete).not.toHaveBeenCalled()
      document.querySelector<HTMLButtonElement>('[data-testid="permanent-delete-confirm"]')!.click()
      await flush()
      expect(permanentDelete).toHaveBeenCalledWith({ id: 'm-1' })
      expect(scroller.querySelector('[data-testid="permanent-delete-m-1"]')).toBeNull()
    },
  )

  it('opens row context menu with reply action and copy submenu', async () => {
    const { scroller, onReply } = await mountMailList()
    const firstRow = scroller.querySelector('[data-testid="mail-row"]') as HTMLElement
    firstRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }))
    await flush()

    const menu = document.body.querySelector('[data-testid="context-menu"]')
    expect(menu).not.toBeNull()

    const replyBtn = Array.from(menu!.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('回复此邮件'),
    ) as HTMLButtonElement
    replyBtn.click()
    await flush()
    expect(onReply).toHaveBeenCalledWith({ id: 'm-1' })
  })
})
