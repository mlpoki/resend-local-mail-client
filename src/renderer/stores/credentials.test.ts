import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The renderer credential store is the only thing that turns two IPC replies
 * into shell state: the configured flag, the loading gate and the runtime
 * banner. It cannot live under `tests/` because that directory typechecks
 * without DOM libs (`window`), so it sits next to the module it covers.
 *
 * The store is module-level by design (one window, one flag), so every test
 * resets the module graph to get a clean instance.
 */
const KEY = 're_TEST_KEY_RENDERER_0001'

type Api = NonNullable<Window['api']>

interface FakeApi {
  api: Api
  status: ReturnType<typeof vi.fn>
  set: ReturnType<typeof vi.fn>
  clear: ReturnType<typeof vi.fn>
}

function fakeApi(): FakeApi {
  const status = vi.fn(async () => ({ ok: true as const, data: { configured: false } }))
  const set = vi.fn(async () => ({ ok: true as const, data: { verified: true } }))
  const clear = vi.fn(async () => ({ ok: true as const, data: undefined }))
  const api = { credential: { status, set, clear } } as unknown as Api
  return { api, status, set, clear }
}

async function loadStore(api: Api | undefined) {
  vi.resetModules()
  vi.stubGlobal('window', { api })
  // Import the alert store first so both modules share one instance after the
  // reset; the credentials store imports it itself.
  const alerts = await import('./runtime-alert')
  const credentials = await import('./credentials')
  return { ...alerts, ...credentials }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('renderer credential store', () => {
  it('loads the configured flag once per renderer session', async () => {
    const fake = fakeApi()
    fake.status.mockResolvedValue({ ok: true as const, data: { configured: true } })
    const { useCredentials } = await loadStore(fake.api)

    const state = useCredentials()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))
    expect(state.configured.value).toBe(true)

    // Components call this freely; only the first call may hit IPC.
    useCredentials()
    expect(fake.status).toHaveBeenCalledTimes(1)
  })

  it('keeps the last known flag and leaves loading when the read fails', async () => {
    const fake = fakeApi()
    fake.status.mockResolvedValue({
      ok: false as const,
      error: { code: 'DATABASE_ERROR' as const, message: 'database is locked' },
    })
    const { useCredentials } = await loadStore(fake.api)

    const state = useCredentials()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    // A failed read must not invent a credential nor wedge the shell.
    expect(state.configured.value).toBe(false)
  })

  it('re-reads the flag after a successful save instead of trusting the reply', async () => {
    const fake = fakeApi()
    fake.status
      .mockResolvedValueOnce({ ok: true as const, data: { configured: false } })
      .mockResolvedValueOnce({ ok: true as const, data: { configured: true } })
    const { useCredentials } = await loadStore(fake.api)
    const state = useCredentials()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    await state.save(KEY)

    expect(fake.set).toHaveBeenCalledWith({ apiKey: KEY })
    expect(fake.status).toHaveBeenCalledTimes(2)
    expect(state.configured.value).toBe(true)
  })

  it('raises the runtime banner and keeps state when the key is rejected', async () => {
    const fake = fakeApi()
    fake.status.mockResolvedValue({ ok: true as const, data: { configured: true } })
    fake.set.mockResolvedValue({
      ok: false as const,
      error: { code: 'AUTH_INVALID' as const, message: 'API key is invalid' },
    })
    const { useCredentials, useRuntimeAlert } = await loadStore(fake.api)
    const state = useCredentials()
    await vi.waitFor(() => expect(state.configured.value).toBe(true))

    await expect(state.save(KEY)).rejects.toMatchObject({ code: 'AUTH_INVALID' })

    expect(useRuntimeAlert().alert.value).toMatchObject({ code: 'AUTH_INVALID' })
    // The stored key did not change, so the flag must not flip and no re-read
    // may be attempted.
    expect(state.configured.value).toBe(true)
    expect(fake.status).toHaveBeenCalledTimes(1)
  })

  it('dismisses a stale banner after a successful save', async () => {
    const fake = fakeApi()
    fake.status.mockResolvedValue({ ok: true as const, data: { configured: true } })
    const { useCredentials, useRuntimeAlert } = await loadStore(fake.api)
    useRuntimeAlert().raise('AUTH_INVALID', 'old key was revoked')
    const state = useCredentials()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    await state.save(KEY)

    expect(useRuntimeAlert().alert.value).toBeNull()
  })

  it('refreshes to unconfigured after a clear', async () => {
    const fake = fakeApi()
    fake.status
      .mockResolvedValueOnce({ ok: true as const, data: { configured: true } })
      .mockResolvedValueOnce({ ok: true as const, data: { configured: false } })
    const { useCredentials } = await loadStore(fake.api)
    const state = useCredentials()
    await vi.waitFor(() => expect(state.configured.value).toBe(true))

    await state.clear()

    expect(fake.clear).toHaveBeenCalledTimes(1)
    expect(state.configured.value).toBe(false)
  })

  it('keeps the flag when clear fails', async () => {
    const fake = fakeApi()
    fake.status.mockResolvedValue({ ok: true as const, data: { configured: true } })
    fake.clear.mockResolvedValue({
      ok: false as const,
      error: { code: 'STORAGE_ERROR' as const, message: 'file is locked' },
    })
    const { useCredentials } = await loadStore(fake.api)
    const state = useCredentials()
    await vi.waitFor(() => expect(state.configured.value).toBe(true))

    await expect(state.clear()).rejects.toMatchObject({ code: 'STORAGE_ERROR' })
    expect(state.configured.value).toBe(true)
  })

  it('does not crash when the preload bridge is missing', async () => {
    const { useCredentials } = await loadStore(undefined)

    const state = useCredentials()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))
    expect(state.configured.value).toBe(false)
  })
})
