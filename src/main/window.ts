import type { BrowserWindowConstructorOptions } from 'electron'

export const APP_TITLE = 'Resend Local Mail'

/**
 * Every window created by the app gets the same hardened webPreferences:
 * no Node in the renderer, context isolation on, Electron sandbox on.
 */
export function buildWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: APP_TITLE,
    backgroundColor: '#f6f7fb',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  }
}

/**
 * Only the dev server and bundled renderer files may be navigated to. Any other
 * in-window navigation (mail links, remote pages) is denied by the caller.
 */
export function isAllowedNavigation(url: string, rendererUrl?: string): boolean {
  if (rendererUrl !== undefined && url.startsWith(rendererUrl)) return true
  return url.startsWith('file://')
}
