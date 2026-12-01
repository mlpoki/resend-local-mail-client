import type { AppSettings } from '../shared/schemas/settings'

/**
 * Window lifecycle and close-to-tray policy (D-05).
 *
 * Kept Electron-free via dependency injection so close/hide/restore/quit
 * transitions can be verified deterministically in unit tests.
 */
export interface LifecycleWindow {
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  hide(): void
}

export interface AppLifecycleDeps {
  settings: { get(): Pick<AppSettings, 'closeToTray'> }
  getWindow: () => LifecycleWindow | null
  onWindowHidden?: () => void
  onWindowShown?: () => void
  quit: () => void
  platform?: NodeJS.Platform
}

export interface AppLifecycle {
  requestQuit(): void
  markQuitting(): void
  isQuitting(): boolean
  handleWindowClose(event: { preventDefault(): void }): void
  handleWindowAllClosed(): void
  restoreWindow(): void
}

export function createAppLifecycle(deps: AppLifecycleDeps): AppLifecycle {
  const platform = deps.platform ?? process.platform
  let quitting = false

  return {
    requestQuit() {
      quitting = true
      deps.quit()
    },

    markQuitting() {
      quitting = true
    },

    isQuitting() {
      return quitting
    },

    handleWindowClose(event) {
      if (quitting || !deps.settings.get().closeToTray) return
      event.preventDefault()
      deps.getWindow()?.hide()
      deps.onWindowHidden?.()
    },

    handleWindowAllClosed() {
      if (platform !== 'darwin' && (quitting || !deps.settings.get().closeToTray)) {
        deps.quit()
      }
    },

    restoreWindow() {
      const win = deps.getWindow()
      if (win === null) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      deps.onWindowShown?.()
    },
  }
}
