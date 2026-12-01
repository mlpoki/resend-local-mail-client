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

type ThemeMode = (typeof themeModes)[number]['id']
type BackgroundPreset = (typeof backgroundPresets)[number]['id'] | 'custom'

const themeMode = ref<ThemeMode>('system')
const backgroundPreset = ref<BackgroundPreset>('none')
const surfaceOpacity = ref(82)
const surfaceBlur = ref(20)
const wallpaper = ref<string | null>(null)
const wallpaperBusy = ref(false)
const systemDark = ref(false)
const resolvedTheme = computed(() =>
  themeMode.value === 'system' ? (systemDark.value ? 'dark' : 'light') : themeMode.value,
)
let started = false
let wallpaperLoaded: Promise<void>

function clamp(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback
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
  surfaceOpacity.value = clamp(value, 65, 96, 82)
  localStorage.setItem('surfaceOpacity', String(surfaceOpacity.value))
}

function setSurfaceBlur(value: number): void {
  surfaceBlur.value = clamp(value, 0, 32, 20)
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
    surfaceOpacity.value = clamp(Number(localStorage.getItem('surfaceOpacity') ?? 82), 65, 96, 82)
    surfaceBlur.value = clamp(Number(localStorage.getItem('surfaceBlur') ?? 20), 0, 32, 20)

    const system = window.matchMedia?.('(prefers-color-scheme: dark)')
    systemDark.value = system?.matches ?? false
    system?.addEventListener('change', (event) => { systemDark.value = event.matches })

    wallpaperLoaded = readWallpaper().then((dataUri) => {
      wallpaper.value = dataUri
      if (dataUri === null && backgroundPreset.value === 'custom') selectBackground('none')
    }).catch(() => {})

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
