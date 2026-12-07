// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'

type Api = NonNullable<Window['api']>

async function flush(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountModal(options: { initialOpen?: boolean } = {}) {
  vi.resetModules()

  const status = vi.fn(async () => ({ ok: true as const, data: { configured: true } }))
  const set = vi.fn(async ({ apiKey }: { apiKey: string }) => ({
    ok: true as const,
    data: { configured: true, verified: apiKey.startsWith('re_') },
  }))
  const clear = vi.fn(async () => ({ ok: true as const, data: undefined }))

  const api = { credential: { status, set, clear } } as unknown as Api
  Object.assign(window, { api })

  const { default: CredentialModal } = await import('./CredentialModal.vue')
  const open = ref(options.initialOpen ?? true)
  const onClose = vi.fn(() => {
    open.value = false
  })
  const onSaved = vi.fn()
  const onCleared = vi.fn()

  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () =>
      h(CredentialModal, {
        open: open.value,
        onClose,
        onSaved,
        onCleared,
      }),
  })
  app.mount(root)
  await flush()

  const query = <T extends HTMLElement = HTMLElement>(testid: string): T => {
    const el = root.querySelector(`[data-testid="${testid}"]`)
    if (el === null) throw new Error(`Missing element [data-testid="${testid}"]`)
    return el as T
  }

  return {
    root,
    open,
    api: { status, set, clear },
    onClose,
    onSaved,
    onCleared,
    query,
    queryMaybe: (testid: string) => root.querySelector(`[data-testid="${testid}"]`),
    destroy() {
      app.unmount()
      root.remove()
    },
  }
}

let active: Awaited<ReturnType<typeof mountModal>> | null = null

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  active?.destroy()
  active = null
  delete (window as { api?: unknown }).api
})

describe('CredentialModal', () => {
  it('renders nothing when closed', async () => {
    active = await mountModal({ initialOpen: false })
    expect(active.queryMaybe('credential-modal')).toBeNull()
  })

  it('validates empty API key submission inline', async () => {
    active = await mountModal()
    expect(active.root.textContent).toContain('Windows 系统密钥保护')

    active.query('credential-modal-save').click()
    await flush()

    expect(active.query('credential-modal-error').textContent).toContain('请先粘贴 Resend API Key')
    expect(active.api.set).not.toHaveBeenCalled()
  })

  it('saves a valid API key, shows success feedback, and emits saved', async () => {
    active = await mountModal()

    const input = active.query<HTMLInputElement>('credential-modal-input')
    input.value = 're_valid_123456'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()

    active.query('credential-modal-save').click()
    await flush()

    expect(active.api.set).toHaveBeenCalledWith({ apiKey: 're_valid_123456' })
    expect(active.query('credential-modal-success').textContent).toContain('已保存')
    await vi.waitFor(() => {
      expect(active?.onSaved).toHaveBeenCalledTimes(1)
    })
  })

  it('requires secondary confirmation before clearing credentials', async () => {
    active = await mountModal()

    active.query('credential-modal-clear-trigger').click()
    await flush()
    expect(active.api.clear).not.toHaveBeenCalled()

    active.query('credential-modal-clear-confirm').click()
    await flush()

    expect(active.api.clear).toHaveBeenCalledTimes(1)
    expect(active.onCleared).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape key press and cancel button', async () => {
    active = await mountModal()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flush()
    expect(active.onClose).toHaveBeenCalledTimes(1)

    active.open.value = true
    await flush()
    active.query('credential-modal-cancel').click()
    await flush()
    expect(active.onClose).toHaveBeenCalledTimes(2)
  })
})
