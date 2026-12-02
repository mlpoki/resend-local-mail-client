import { ref } from 'vue'
import { callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { playDataUri, playSystemChime } from '../lib/sound'
import { CUSTOM_SOUND_FALLBACK_REASON, DEFAULT_SETTINGS } from '../../shared/settings'
import type {
  AppSettings,
  NotifySound,
  PickSoundResult,
  SoundDataResult,
} from '../../shared/schemas/settings'

/**
 * Renderer settings state (#14 / A-14).
 *
 * One module-level instance so `Settings.vue` and `App.vue`'s background
 * sound-event listener always agree on current settings and fallback notices.
 */
const settings = ref<AppSettings>({ ...DEFAULT_SETTINGS })
const loading = ref(true)
const saving = ref(false)
const error = ref<string | null>(null)
const soundFilename = ref<string | null>(null)
const soundFallbackNotice = ref<string | null>(null)
let started: Promise<void> | null = null

async function fallbackToSystem(notice: string = CUSTOM_SOUND_FALLBACK_REASON): Promise<void> {
  soundFilename.value = null
  soundFallbackNotice.value = notice
  try {
    const next = await callIpc<AppSettings>(() =>
      bridge().settings.set({ patch: { notifySound: 'system' } }),
    )
    settings.value = next
  } catch (failure) {
    error.value = describeFailure(failure)
  }
}

/** Reloads settings from the main process and validates any active custom sound. */
async function refresh(): Promise<void> {
  if (!window.api?.settings) {
    loading.value = false
    return
  }
  error.value = null
  try {
    const loaded = await callIpc<AppSettings>(() => bridge().settings.get())
    settings.value = loaded

    if (loaded.notifySound === 'custom') {
      const data = await callIpc<SoundDataResult | null>(() => bridge().settings.soundData())
      if (data === null) {
        await fallbackToSystem()
      }
    }
  } catch (failure) {
    error.value = describeFailure(failure)
  } finally {
    loading.value = false
  }
}

/** Applies a partial update and synchronises the clamped settings returned by main. */
async function update(patch: Partial<AppSettings>): Promise<AppSettings | null> {
  if (!window.api?.settings) return null
  saving.value = true
  error.value = null
  try {
    const next = await callIpc<AppSettings>(() => bridge().settings.set({ patch }))
    settings.value = next
    if (patch.notifySound !== undefined && patch.notifySound !== 'custom') {
      soundFallbackNotice.value = null
    }
    return next
  } catch (failure) {
    error.value = describeFailure(failure)
    return null
  } finally {
    saving.value = false
  }
}

/** Opens the main-process file picker and activates `custom` sound when a file is chosen. */
async function pickSound(): Promise<boolean> {
  if (!window.api?.settings) return false
  saving.value = true
  error.value = null
  try {
    const picked = await callIpc<PickSoundResult | null>(() => bridge().settings.pickSound())
    if (picked === null) return false

    soundFilename.value = picked.filename
    soundFallbackNotice.value = null
    const next = await callIpc<AppSettings>(() =>
      bridge().settings.set({ patch: { notifySound: 'custom' } }),
    )
    settings.value = next
    return true
  } catch (failure) {
    error.value = describeFailure(failure)
    return false
  } finally {
    saving.value = false
  }
}

/** Switches notification sound mode, prompting to pick a file if `custom` has none yet. */
async function selectNotifySound(mode: NotifySound): Promise<boolean> {
  if (mode !== 'custom') {
    const next = await update({ notifySound: mode })
    return next !== null
  }

  if (soundFilename.value === null && window.api?.settings) {
    const existing = await callIpc<SoundDataResult | null>(() => bridge().settings.soundData()).catch(
      () => null,
    )
    if (existing === null) {
      return pickSound()
    }
  }

  const next = await update({ notifySound: 'custom' })
  return next !== null
}

/** Plays the configured custom sound `data:` URI, falling back to system sound on failure. */
async function playCustomNotificationSound(): Promise<boolean> {
  if (!window.api?.settings) return false
  try {
    const data = await callIpc<SoundDataResult | null>(() => bridge().settings.soundData())
    if (data === null) {
      await fallbackToSystem()
      playSystemChime()
      return false
    }
    const played = await playDataUri(data.dataUri)
    if (!played) {
      await fallbackToSystem('自定义通知音效无法播放，已自动回落为系统音效。')
      playSystemChime()
      return false
    }
    return true
  } catch (failure) {
    error.value = describeFailure(failure)
    return false
  }
}

/** Previews the currently selected notification sound from the settings page. */
async function previewSound(): Promise<void> {
  error.value = null
  const mode = settings.value.notifySound
  if (mode === 'off') return
  if (mode === 'system') {
    playSystemChime()
    return
  }
  await playCustomNotificationSound()
}

/** Records a fallback notice triggered by the main-process notifier and reloads settings. */
function handleSoundFallback(reason: string): void {
  soundFilename.value = null
  soundFallbackNotice.value = reason
  void refresh()
}

function dismissSoundFallbackNotice(): void {
  soundFallbackNotice.value = null
}

export interface SettingsState {
  readonly settings: Readonly<typeof settings>
  readonly loading: Readonly<typeof loading>
  readonly saving: Readonly<typeof saving>
  readonly error: Readonly<typeof error>
  readonly soundFilename: Readonly<typeof soundFilename>
  readonly soundFallbackNotice: Readonly<typeof soundFallbackNotice>
  refresh(): Promise<void>
  update(patch: Partial<AppSettings>): Promise<AppSettings | null>
  pickSound(): Promise<boolean>
  selectNotifySound(mode: NotifySound): Promise<boolean>
  previewSound(): Promise<void>
  playCustomNotificationSound(): Promise<boolean>
  handleSoundFallback(reason: string): void
  dismissSoundFallbackNotice(): void
}

/** Returns the shared settings store, loading initial values once per session. */
export function useSettings(): SettingsState {
  if (started === null) started = refresh()
  return {
    settings,
    loading,
    saving,
    error,
    soundFilename,
    soundFallbackNotice,
    refresh,
    update,
    pickSound,
    selectNotifySound,
    previewSound,
    playCustomNotificationSound,
    handleSoundFallback,
    dismissSoundFallbackNotice,
  }
}

export function resetSettingsStore(): void {
  settings.value = { ...DEFAULT_SETTINGS }
  loading.value = true
  saving.value = false
  error.value = null
  soundFilename.value = null
  soundFallbackNotice.value = null
  started = null
}
