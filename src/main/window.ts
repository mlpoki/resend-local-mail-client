import type { BrowserWindowConstructorOptions, NativeImage } from 'electron'

export const APP_TITLE = 'Resend Local Mail'
export const APP_USER_MODEL_ID = 'com.resend.localmail'

/**
 * Every window created by the app gets the same hardened webPreferences:
 * no Node in the renderer, context isolation on, Electron sandbox on.
 */
export function buildWindowOptions(
  preloadPath: string,
  icon?: NativeImage,
): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: APP_TITLE,
    autoHideMenuBar: true,
    ...(icon === undefined ? {} : { icon }),
    backgroundColor: '#f6f7fb',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  }
}

/**
 * Only the bundled renderer document (production) or the dev server origin
 * (development) may be navigated to. Everything else — mail links, remote
 * pages, other local files — is denied by the caller. Prefix comparison is
 * deliberately avoided: `localhost:5173.evil.test` must not pass.
 */
export function isAllowedNavigation(url: string, rendererBase: string): boolean {
  let target: URL
  let base: URL
  try {
    target = new URL(url)
    base = new URL(rendererBase)
  } catch {
    return false
  }

  if (base.protocol === 'file:') {
    return target.protocol === 'file:' && target.pathname === base.pathname
  }
  return target.origin === base.origin
}
