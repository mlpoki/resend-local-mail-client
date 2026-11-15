import { describe, expect, it, vi } from 'vitest'
import { createAttachmentHandlers } from '../../src/main/ipc/attachment'
import type { AttachmentService } from '../../src/main/core/attachments'

/**
 * The two `attachment.*` channels (`docs/v1-scope.md` §5).
 *
 * Thin, like every other IPC module here, but the contract has one detail worth pinning:
 * `attachment.download` answers `{ localPath }` and `attachment.reveal` answers `void`.
 * A handler that returned a boolean, or a reveal that echoed the path, would still
 * "work" while quietly disagreeing with §5 — and the renderer would then depend on the
 * extra field.
 */
function service() {
  const download = vi.fn(async () => ({ localPath: '/data/attachments/e/a-invoice.pdf' }))
  const reveal = vi.fn()
  return {
    service: { download, reveal } as unknown as AttachmentService,
    download,
    reveal,
  }
}

describe('attachment handlers', () => {
  it('downloads by attachment id and answers the local path', async () => {
    const fake = service()
    const handlers = createAttachmentHandlers({ service: fake.service })

    const result = await (
      handlers['attachment.download'] as (input: unknown) => Promise<{ localPath: string }>
    )({ attachmentId: 'att-1' })

    expect(result).toEqual({ localPath: '/data/attachments/e/a-invoice.pdf' })
    expect(fake.download).toHaveBeenCalledWith({ attachmentId: 'att-1' })
  })

  it('reveals by attachment id and answers nothing', () => {
    const fake = service()
    const handlers = createAttachmentHandlers({ service: fake.service })

    const result = (handlers['attachment.reveal'] as (input: unknown) => void)({
      attachmentId: 'att-1',
    })

    expect(result).toBeUndefined()
    expect(fake.reveal).toHaveBeenCalledWith({ attachmentId: 'att-1' })
    expect(fake.download).not.toHaveBeenCalled()
  })

  it('lets a service failure propagate as a typed error', async () => {
    // The router turns a thrown `AppErrorException` into the shared `Err` envelope, so the
    // handler must not swallow one: §8 routes `ATTACHMENT_FAILED` to the retry button.
    const fake = service()
    fake.download.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { code: 'ATTACHMENT_FAILED' }),
    )
    const handlers = createAttachmentHandlers({ service: fake.service })

    await expect(
      (handlers['attachment.download'] as (input: unknown) => Promise<unknown>)({
        attachmentId: 'att-1',
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_FAILED' })
  })

  it('answers the retry through the same channel, so the UI needs no second path', async () => {
    // "保留可重试入口" is a property of the *channel*, not of the renderer: the retry
    // button calls `attachment.download` again. A separate `attachment.retry` would be a
    // channel outside §5's 30.
    const fake = service()
    fake.download.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { code: 'ATTACHMENT_FAILED' }),
    )
    const handlers = createAttachmentHandlers({ service: fake.service })
    const call = handlers['attachment.download'] as (input: unknown) => Promise<{
      localPath: string
    }>

    await expect(call({ attachmentId: 'att-1' })).rejects.toMatchObject({
      code: 'ATTACHMENT_FAILED',
    })

    expect(await call({ attachmentId: 'att-1' })).toEqual({
      localPath: '/data/attachments/e/a-invoice.pdf',
    })
    expect(fake.download).toHaveBeenCalledTimes(2)
  })
})
