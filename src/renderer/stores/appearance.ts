import { computed, effectScope, readonly, ref, watchEffect } from 'vue'
import { compressWallpaper, readWallpaper, writeWallpaper } from '../lib/wallpaper-db'

export const themeModes = [
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' },
  { id: 'system', label: '跟随系统', icon: 'monitor' },
] as const

export const backgroundPresets = [
  { id: 'none', label: '无背景' },
  { id: 'mist-blue', label: '晨雾晴蓝' },
  { id: 'warm-sand', label: '暖杏纸帛' },
  { id: 'sage-dew', label: '浅苔鼠尾草' },
  { id: 'aurora-night', label: '极夜靛青' },
  { id: 'obsidian-glow', label: '暮石炭光' },
] as const

export const appearanceRanges = {
  opacity: { min: 65, max: 96, initial: 82 },
  blur: { min: 0, max: 32, initial: 20 },
} as const

type ThemeMode = (typeof themeModes)[number]['id']
type BackgroundPreset = (typeof backgroundPresets)[number]['id'] | 'custom'

const themeMode = ref<ThemeMode>('system')
const backgroundPreset = ref<BackgroundPreset>('none')
const surfaceOpacity = ref<number>(appearanceRanges.opacity.initial)
const surfaceBlur = ref<number>(appearanceRanges.blur.initial)
const wallpaper = ref<string | null>(null)
const wallpaperBusy = ref(false)
const systemDark = ref(false)
const resolvedTheme = computed(() =>
  themeMode.value === 'system' ? (systemDark.value ? 'dark' : 'light') : themeMode.value,
)
let started = false
let wallpaperLoaded: Promise<void>

function clamp(value: number, range: { min: number; max: number; initial: number }): number {
  return Number.isFinite(value)
    ? Math.round(Math.min(range.max, Math.max(range.min, value)))
    : range.initial
}

function selectBackground(preset: BackgroundPreset): void {
  backgroundPreset.value = preset
  localStorage.setItem('backgroundPreset', preset)
}

function setThemeMode(mode: ThemeMode): void {
  themeMode.value = mode
  localStorage.setItem('themeMode', mode)
}

function setSurfaceOpacity(value: number): void {
  surfaceOpacity.value = clamp(value, appearanceRanges.opacity)
  localStorage.setItem('surfaceOpacity', String(surfaceOpacity.value))
}

function setSurfaceBlur(value: number): void {
  surfaceBlur.value = clamp(value, appearanceRanges.blur)
  localStorage.setItem('surfaceBlur', String(surfaceBlur.value))
}

async function updateWallpaper(file: File | null): Promise<void> {
  if (wallpaperBusy.value) return
  wallpaperBusy.value = true
  try {
    await wallpaperLoaded
    const dataUri = file === null ? null : await compressWallpaper(file)
    await writeWallpaper(dataUri)
    wallpaper.value = dataUri
    if (dataUri !== null) selectBackground('custom')
    else if (backgroundPreset.value === 'custom') selectBackground('none')
  } finally {
    wallpaperBusy.value = false
  }
}

export function useAppearance() {
  if (!started) {
    started = true
    const savedTheme = localStorage.getItem('themeMode')
    const savedPreset = localStorage.getItem('backgroundPreset')
    themeMode.value = themeModes.find(({ id }) => id === savedTheme)?.id ?? 'system'
    backgroundPreset.value = savedPreset === 'custom'
      ? 'custom'
      : backgroundPresets.find(({ id }) => id === savedPreset)?.id ?? 'none'
    surfaceOpacity.value = clamp(
      Number(localStorage.getItem('surfaceOpacity') ?? appearanceRanges.opacity.initial),
      appearanceRanges.opacity,
    )
    surfaceBlur.value = clamp(
      Number(localStorage.getItem('surfaceBlur') ?? appearanceRanges.blur.initial),
      appearanceRanges.blur,
    )

    const system = window.matchMedia?.('(prefers-color-scheme: dark)')
    systemDark.value = system?.matches ?? false
    system?.addEventListener('change', (event) => { systemDark.value = event.matches })

    wallpaperLoaded = readWallpaper().catch(() => null).then((dataUri) => {
      wallpaper.value = dataUri
      if (dataUri === null && backgroundPreset.value === 'custom') selectBackground('none')
    })

    // Keep this effect alive for the window lifetime, independently of the first caller.
    effectScope(true).run(() => watchEffect(() => {
      const root = document.documentElement
      root.dataset.theme = resolvedTheme.value
      root.dataset.background = backgroundPreset.value === 'custom' && wallpaper.value === null
        ? 'none'
        : backgroundPreset.value
      if (wallpaper.value) root.style.setProperty('--md-custom-wallpaper', `url("${wallpaper.value}")`)
      else root.style.removeProperty('--md-custom-wallpaper')
      root.style.setProperty('--md-surface-alpha', String(surfaceOpacity.value / 100))
      root.style.setProperty('--md-backdrop-blur', `${surfaceBlur.value}px`)
    }, { flush: 'sync' }))
  }

  return {
    themeMode: readonly(themeMode),
    resolvedTheme,
    backgroundPreset: readonly(backgroundPreset),
    surfaceOpacity: readonly(surfaceOpacity),
    surfaceBlur: readonly(surfaceBlur),
    wallpaper: readonly(wallpaper),
    wallpaperBusy: readonly(wallpaperBusy),
    setThemeMode,
    toggleTheme: () => setThemeMode(resolvedTheme.value === 'dark' ? 'light' : 'dark'),
    selectBackground,
    setSurfaceOpacity,
    setSurfaceBlur,
    updateWallpaper,
  }
}
