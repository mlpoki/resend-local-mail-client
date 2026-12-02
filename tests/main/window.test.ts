import { describe, expect, it } from 'vitest'
import type { NativeImage } from 'electron'
import { APP_TRAY_ICON_DATA_URL, createAppIconPng } from '../../src/main/app-icon'
import { APP_TITLE, buildWindowOptions, isAllowedNavigation } from '../../src/main/window'

describe('buildWindowOptions', () => {
  it('isolates the renderer, hides menu bar, and enables the Electron sandbox', () => {
    const options = buildWindowOptions('C:/app/out/preload/index.cjs')
    const prefs = options.webPreferences

    expect(prefs?.contextIsolation).toBe(true)
    expect(prefs?.nodeIntegration).toBe(false)
    expect(prefs?.sandbox).toBe(true)
    expect(prefs?.webSecurity).toBe(true)
    expect(prefs?.allowRunningInsecureContent).toBe(false)
    expect(prefs?.preload).toBe('C:/app/out/preload/index.cjs')
    expect(options.title).toBe(APP_TITLE)
    expect(options.autoHideMenuBar).toBe(true)
    expect(options.icon).toBeUndefined()
    // Don't paint a blank window before the renderer is ready.
    expect(options.show).toBe(false)
  })

  it('forwards an optional native icon when provided', () => {
    const fakeIcon = { isEmpty: () => false } as unknown as NativeImage
    const options = buildWindowOptions('C:/app/out/preload/index.cjs', fakeIcon)
    expect(options.icon).toBe(fakeIcon)
  })
})

describe('createAppIconPng', () => {
  it('generates a valid 256x256 PNG with IHDR dimensions and tray data URL', () => {
    const png = createAppIconPng(256)
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(256)
    expect(png.readUInt32BE(20)).toBe(256)
    expect(APP_TRAY_ICON_DATA_URL.startsWith('data:image/png;base64,')).toBe(true)
  })
})

describe('isAllowedNavigation', () => {
  it('allows only the bundled renderer document in production', () => {
    const base = 'file:///D:/app/out/renderer/index.html'
    expect(isAllowedNavigation('file:///D:/app/out/renderer/index.html#mail', base)).toBe(true)
    expect(isAllowedNavigation('file:///D:/app/out/renderer/other.html', base)).toBe(false)
    expect(isAllowedNavigation('https://attacker.test/', base)).toBe(false)
  })

  it('allows only the dev server origin in development', () => {
    const base = 'http://localhost:5173/'
    expect(isAllowedNavigation('http://localhost:5173/mail/1', base)).toBe(true)
    expect(isAllowedNavigation('http://localhost:5173.evil.test/', base)).toBe(false)
    expect(isAllowedNavigation('https://attacker.test/', base)).toBe(false)
  })

  it('refuses to guess when the URL or the base is malformed', () => {
    expect(isAllowedNavigation('not a url', 'file:///D:/app/out/renderer/index.html')).toBe(false)
    expect(isAllowedNavigation('file:///D:/app/out/renderer/index.html', 'not a url')).toBe(false)
  })

  it('refuses every destination a mail-body link could ask for', () => {
    // B-10 / §7.6: the frame intercepts a body link and the page asks the user, but `will-navigate`
    // is the last gate and it runs in the main process. A mail's link must never become a
    // navigation — not to a remote page, not to a local program, not to `about:`.
    const base = 'file:///D:/app/out/renderer/index.html'

    for (const url of [
      'https://example.test/',
      'http://example.test/',
      'file:///C:/Windows/notepad.exe',
      'about:blank',
      'data:text/html,<p>x</p>',
      'javascript:alert(1)',
    ]) {
      expect(isAllowedNavigation(url, base)).toBe(false)
    }
  })
})
