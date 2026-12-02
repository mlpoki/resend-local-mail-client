// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { DEFAULT_SETTINGS } from '../../shared/settings'
import type { AppSettings, PickSoundResult, SoundDataResult } from '../../shared/schemas/settings'

type Api = NonNullable<Window['api']>

async function flush(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountSettings(options: {
  initial?: Partial<AppSettings>
  pickResult?: PickSoundResult | null
  soundDataResult?: SoundDataResult | null
} = {}) {
  vi.resetModules()

  let current: AppSettings = { ...DEFAULT_SETTINGS, ...options.initial }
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
  const pickSound = vi.fn(async () => ({
    ok: true as const,
    data: options.pickResult === undefined ? { filename: 'tone.mp3' } : options.pickResult,
  }))
  const soundData = vi.fn(async () => ({
    ok: true as const,
    data:
      options.soundDataResult === undefined
        ? { mime: 'audio/mpeg', dataUri: 'data:audio/mpeg;base64,SUQz' }
        : options.soundDataResult,
  }))

  const api = { settings: { get, set, pickSound, soundData } } as unknown as Api
  Object.assign(window, { api })

  const playSpy = vi.fn(async () => {})
  vi.stubGlobal(
    'Audio',
    class {
      play = playSpy
    },
  )

  const { default: Settings } = await import('./Settings.vue')
  const onConfigureCredentials = vi.fn()
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () => h(Settings, { onConfigureCredentials }),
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
    api: { get, set, pickSound, soundData },
    playSpy,
    onConfigureCredentials,
    query,
    queryMaybe: (testid: string) => root.querySelector(`[data-testid="${testid}"]`),
    destroy() {
      app.unmount()
      root.remove()
    },
  }
}

let active: Awaited<ReturnType<typeof mountSettings>> | null = null

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  active?.destroy()
  active = null
  delete (window as { api?: unknown }).api
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('Settings page', () => {
  it('restores background controls after a reload without sending appearance settings over IPC', async () => {
    active = await mountSettings()
    expect(active.query<HTMLInputElement>('appearance-opacity').disabled).toBe(true)
    active.query('appearance-background-aurora-night').click()
    await flush()
    const opacity = active.query<HTMLInputElement>('appearance-opacity')
    expect(opacity.disabled).toBe(false)
    opacity.value = '71'
    opacity.dispatchEvent(new Event('input', { bubbles: true }))
    expect(localStorage.getItem('surfaceOpacity')).toBe('71')
    expect(active.api.set).not.toHaveBeenCalled()
    active.destroy()

    active = await mountSettings()
    expect(document.documentElement.dataset.background).toBe('aurora-night')
    expect(active.query<HTMLInputElement>('appearance-opacity').value).toBe('71')
  })

  it('saves polling intervals and reflects clamped values returned by main process', async () => {
    active = await mountSettings()

    const visibleInput = active.query<HTMLInputElement>('input-poll-visible')
    const bgInput = active.query<HTMLInputElement>('input-poll-background')
    expect(bgInput.value).toBe('60')

    visibleInput.value = '1'
    visibleInput.dispatchEvent(new Event('input'))
    bgInput.value = '9999'
    bgInput.dispatchEvent(new Event('input'))
    await flush()

    active.query('btn-save-polling').click()
    await flush()

    expect(active.api.set).toHaveBeenCalledWith({
      patch: { pollVisibleSeconds: 1, pollBackgroundSeconds: 9999 },
    })
    expect(visibleInput.value).toBe('10')
    expect(bgInput.value).toBe('1800')
  })

  it('toggles tray, startup and notification switches', async () => {
    active = await mountSettings()

    const closeToTray = active.query<HTMLInputElement>('toggle-close-to-tray')
    closeToTray.checked = true
    closeToTray.dispatchEvent(new Event('change'))
    await flush()
    expect(active.api.set).toHaveBeenLastCalledWith({ patch: { closeToTray: true } })

    const startup = active.query<HTMLInputElement>('toggle-launch-on-startup')
    startup.checked = true
    startup.dispatchEvent(new Event('change'))
    await flush()
    expect(active.api.set).toHaveBeenLastCalledWith({ patch: { launchOnStartup: true } })

    const notify = active.query<HTMLInputElement>('toggle-notify-on-new-mail')
    notify.checked = false
    notify.dispatchEvent(new Event('change'))
    await flush()
    expect(active.api.set).toHaveBeenLastCalledWith({ patch: { notifyOnNewMail: false } })
  })

  it('picks custom sound, displays filename, previews it, and falls back when file vanishes', async () => {
    active = await mountSettings()

    active.query('btn-pick-sound').click()
    await flush()

    expect(active.query('custom-sound-filename').textContent).toContain('tone.mp3')
    expect(active.query('select-notify-sound').getAttribute('data-value')).toBe('custom')

    active.query('btn-preview-sound').click()
    await flush()
    expect(active.playSpy).toHaveBeenCalledTimes(1)

    // Simulate file removed on disk when previewed again.
    active.api.soundData.mockResolvedValueOnce({ ok: true as const, data: null })
    active.query('btn-preview-sound').click()
    await flush()

    expect(active.query('select-notify-sound').getAttribute('data-value')).toBe('system')
    expect(active.queryMaybe('sound-fallback-notice')?.textContent).toContain('回落为系统音效')
  })

  it('omits known limitations and emits configure-credentials when clicked', async () => {
    active = await mountSettings()

    expect(active.queryMaybe('settings-known-limitations')).toBeNull()

    active.query('btn-reconfigure-credentials').click()
    await flush()
    expect(active.onConfigureCredentials).toHaveBeenCalledTimes(1)
  })

  it('reverts select back to system when switching to custom without a file and cancelling picker', async () => {
    active = await mountSettings({ pickResult: null, soundDataResult: null })

    const select = active.query('select-notify-sound')
    expect(select.getAttribute('data-value')).toBe('system')

    select.click()
    await flush()
    const customOption = document.body.querySelector('[data-option-value="custom"]') as HTMLButtonElement
    expect(customOption).not.toBeNull()
    customOption.click()
    await flush()

    expect(active.api.pickSound).toHaveBeenCalledTimes(1)
    expect(select.getAttribute('data-value')).toBe('system')
  })

  it('places autoDownloadAttachments switch between appearance and sync-polling and persists changes', async () => {
    active = await mountSettings()

    const cards = Array.from(active.root.querySelectorAll('section.card, section[data-testid="appearance-settings"]'))
    const attachmentsCard = active.query('settings-attachments-card')
    const appearanceIndex = cards.findIndex((el) => el.getAttribute('data-testid') === 'appearance-settings')
    const attachmentsIndex = cards.indexOf(attachmentsCard)
    const syncIndex = cards.findIndex((el) => el.textContent?.includes('同步与轮询'))
    expect(appearanceIndex).toBeGreaterThanOrEqual(0)
    expect(attachmentsIndex).toBe(appearanceIndex + 1)
    expect(syncIndex).toBe(attachmentsIndex + 1)

    const toggle = active.query<HTMLInputElement>('toggle-auto-download-attachments')
    expect(toggle.checked).toBe(true)
    toggle.checked = false
    toggle.dispatchEvent(new Event('change'))
    await flush()

    expect(active.api.set).toHaveBeenLastCalledWith({ patch: { autoDownloadAttachments: false } })
  })
})
