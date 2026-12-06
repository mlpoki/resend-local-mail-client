// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import MailDeleteDialog from './MailDeleteDialog.vue'
import { useMail } from '../stores/mail'

it('keeps the clear-trash dialog busy until deletion and space reclamation finish', async () => {
  let finish!: (outcome: { ok: boolean; deletedCount: number }) => void
  const empty = vi.spyOn(useMail(), 'emptyTrash').mockImplementation(() =>
    new Promise((resolve) => { finish = resolve }),
  )
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  const cancel = vi.fn()
  const deleted = vi.fn()
  const app = createApp({ render: () => h(MailDeleteDialog, { target: { count: 7 }, onCancel: cancel, onDeleted: deleted }) })
  try {
    app.mount(document.createElement('div'))
    const dialog = document.querySelector('dialog')!
    expect(dialog.textContent).toContain('将彻底删除回收站里的全部 7 封邮件及其本地附件')
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid="mail-empty-trash-confirm"]')!
    confirm.click()
    await nextTick()
    expect(confirm.disabled).toBe(true)
    expect(confirm.textContent).toContain('正在清空并整理空间…')
    expect(confirm.querySelector('.spinner')).not.toBeNull()
    expect(dialog.querySelector('button')?.disabled).toBe(true)
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    dialog.dispatchEvent(new MouseEvent('click', { clientX: -1 }))
    expect(cancel).not.toHaveBeenCalled()
    expect(deleted).not.toHaveBeenCalled()
    finish({ ok: true, deletedCount: 7 })
    await Promise.resolve()
    await nextTick()
    expect(deleted).toHaveBeenCalledOnce()
  } finally {
    app.unmount()
    empty.mockRestore()
  }
})
