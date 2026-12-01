// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../shared/settings'
import type { AppSettings } from '../../shared/schemas/settings'

type Api = NonNullable<Window['api']>

function fakeSettingsApi(initial: Partial<AppSettings> = {}) {
  let current: AppSettings = { ...DEFAULT_SETTINGS, ...initial }
  const get = vi.fn(async () => ({ ok: true as const, data: { ...current } }))
  const set = vi.fn(async ({ patch }: { patch: Partial<AppSettings> }) => {
    current = {
      ...current,
      ...patch,
      ...(patch.pollVisibleSeconds !== undefined
        ? { pollVisibleSeconds: Math.max(10, Math.min(600, Math.trunc(patch.pollVisibleSeconds))) }
        : {}),
      ...(patch.pollBackgroundSeconds !== undefined
        ? {
            pollBackgroundSeconds: Math.max(
              0,
              Math.min(1800, Math.trunc(patch.pollBackgroundSeconds)),
            ),
          }
        : {}),
    }
    return { ok: true as const, data: { ...current } }
  })
  const pickSound = vi.fn(async () => ({ ok: true as const, data: { filename: 'ding.wav' } }))
  const soundData = vi.fn(async () => ({
    ok: true as const,
    data: {
      mime: 'audio/wav',
      dataUri: 'data:audio/wav;base64,UklGRg==',
    } as { mime: string; dataUri: string } | null,
  }))

  const api = {
    settings: { get, set, pickSound, soundData },
  } as unknown as Api

  return { api, get, set, pickSound, soundData }
}

async function loadStore(api: Api) {
  vi.resetModules()
  Object.assign(window, { api })
  return import('./settings')
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  delete (window as { api?: unknown }).api
  vi.unstubAllGlobals()
})

describe('renderer settings store', () => {
  it('loads defaults including pollBackgroundSeconds=60', async () => {
    const fake = fakeSettingsApi()
    const { useSettings } = await loadStore(fake.api)

    const state = useSettings()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    expect(state.settings.value.pollBackgroundSeconds).toBe(60)
    expect(state.settings.value.notifySound).toBe('system')
    expect(fake.get).toHaveBeenCalledTimes(1)
  })

  it('stores the clamped response returned by settings.set', async () => {
    const fake = fakeSettingsApi()
    const { useSettings } = await loadStore(fake.api)

    const state = useSettings()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    const updated = await state.update({ pollVisibleSeconds: 1 })
    expect(updated?.pollVisibleSeconds).toBe(10)
    expect(state.settings.value.pollVisibleSeconds).toBe(10)
  })

  it('picks a custom sound, exposes only filename, and switches notifySound to custom', async () => {
    const fake = fakeSettingsApi()
    const { useSettings } = await loadStore(fake.api)

    const state = useSettings()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    const picked = await state.pickSound()
    expect(picked).toBe(true)
    expect(state.soundFilename.value).toBe('ding.wav')
    expect(state.settings.value.notifySound).toBe('custom')
  })

  it('falls back to system and shows notice when custom sound data is missing on preview', async () => {
    const fake = fakeSettingsApi({ notifySound: 'custom' })
    fake.soundData
      .mockResolvedValueOnce({
        ok: true as const,
        data: { mime: 'audio/wav', dataUri: 'data:audio/wav;base64,UklGRg==' },
      })
      .mockResolvedValueOnce({ ok: true as const, data: null })

    const { useSettings } = await loadStore(fake.api)
    const state = useSettings()
    await vi.waitFor(() => expect(state.loading.value).toBe(false))

    await state.previewSound()

    expect(state.settings.value.notifySound).toBe('system')
    expect(state.soundFilename.value).toBeNull()
    expect(state.soundFallbackNotice.value).toContain('回落为系统音效')
  })
})
