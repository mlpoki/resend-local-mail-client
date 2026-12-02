// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

it('follows the live system theme until the user chooses a persistent override', async () => {
  const system = new EventTarget() as MediaQueryList
  Object.defineProperty(system, 'matches', { value: true, writable: true })
  vi.stubGlobal('matchMedia', () => system)

  try {
    const { useAppearance } = await import('./appearance')
    const appearance = useAppearance()
    expect(document.documentElement.dataset.theme).toBe('dark')

    appearance.toggleTheme()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(localStorage.getItem('themeMode')).toBe('light')

    system.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
    expect(document.documentElement.dataset.theme).toBe('light')

    appearance.setThemeMode('system')
    expect(document.documentElement.dataset.theme).toBe('dark')
    Object.defineProperty(system, 'matches', { value: false })
    system.dispatchEvent(Object.assign(new Event('change'), { matches: false }))
    expect(document.documentElement.dataset.theme).toBe('light')
  } finally {
    vi.unstubAllGlobals()
    localStorage.clear()
  }
})

it('shows no background when a saved local image cannot be read', async () => {
  vi.resetModules()
  vi.stubGlobal('indexedDB', {
    open() {
      throw new Error('Storage unavailable')
    },
  })
  localStorage.setItem('backgroundPreset', 'custom')

  try {
    const { useAppearance } = await import('./appearance')
    const appearance = useAppearance()
    await vi.waitFor(() => {
      expect(appearance.backgroundPreset.value).toBe('none')
      expect(document.documentElement.dataset.background).toBe('none')
    })
  } finally {
    vi.unstubAllGlobals()
    localStorage.clear()
  }
})

it('allows surface opacity down to 20% and defaults to 68%', async () => {
  vi.resetModules()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn() }))

  try {
    const { appearanceRanges, useAppearance } = await import('./appearance')
    const appearance = useAppearance()

    expect(appearanceRanges.opacity).toEqual({ min: 20, max: 96, initial: 68 })
    expect(appearance.surfaceOpacity.value).toBe(68)

    appearance.setSurfaceOpacity(20)
    expect(appearance.surfaceOpacity.value).toBe(20)
    expect(document.documentElement.style.getPropertyValue('--md-surface-alpha')).toBe('0.2')

    appearance.setSurfaceOpacity(5)
    expect(appearance.surfaceOpacity.value).toBe(20)

    appearance.setSurfaceOpacity(120)
    expect(appearance.surfaceOpacity.value).toBe(96)
  } finally {
    vi.unstubAllGlobals()
    localStorage.clear()
  }
})
