import { describe, expect, it } from 'vitest'
import { APP_TITLE, buildWindowOptions, isAllowedNavigation } from '../../src/main/window'

describe('buildWindowOptions', () => {
  it('isolates the renderer and enables the Electron sandbox', () => {
    const options = buildWindowOptions('C:/app/out/preload/index.cjs')
    const prefs = options.webPreferences

    expect(prefs?.contextIsolation).toBe(true)
    expect(prefs?.nodeIntegration).toBe(false)
    expect(prefs?.sandbox).toBe(true)
    expect(prefs?.webSecurity).toBe(true)
    expect(prefs?.allowRunningInsecureContent).toBe(false)
    expect(prefs?.preload).toBe('C:/app/out/preload/index.cjs')
    expect(options.title).toBe(APP_TITLE)
    // Don't paint a blank window before the renderer is ready.
    expect(options.show).toBe(false)
  })

  it('denies navigation away from the renderer origin', () => {
    expect(isAllowedNavigation('file:///app/out/renderer/index.html')).toBe(true)
    expect(isAllowedNavigation('https://attacker.test/')).toBe(false)
    expect(isAllowedNavigation('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
    expect(isAllowedNavigation('https://attacker.test/', 'http://localhost:5173')).toBe(false)
  })
})
