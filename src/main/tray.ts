/**
 * System tray integration (D-05).
 *
 * Menu actions stay strictly in the main process: in particular, "打开数据目录"
 * invokes `openPath(userDataDir)` directly instead of crossing IPC (`docs/v1-implementation-spec.md` D-05).
 */

/** Minimal valid 16x16 PNG (solid #4C7CE0) encoded as a data URL so no external asset path is needed. */
export const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGPwqXnwnxLMMGrAqAGjBgwXAwBOTqcfxYNLbAAAAABJRU5ErkJggg=='

export type TrayMenuItem =
  | { label: string; click: () => void }
  | { type: 'separator' }

export interface TrayLike {
  setToolTip(toolTip: string): void
  setContextMenu(menu: unknown): void
  on(event: 'click' | 'double-click', listener: () => void): void
  destroy(): void
}

export interface AppTrayDeps {
  createTray: (iconDataUrl: string) => TrayLike
  buildMenu: (template: TrayMenuItem[]) => unknown
  openPath: (path: string) => Promise<string>
  userDataDir: string
  onShowWindow: () => void
  onSyncNow: () => void
  onQuit: () => void
  tooltip?: string
  logger?: { warn(fields: { operation: string; message?: string }): void }
}

export interface AppTray {
  destroy(): void
}

export function createAppTray(deps: AppTrayDeps): AppTray {
  const tray = deps.createTray(TRAY_ICON_DATA_URL)
  tray.setToolTip(deps.tooltip ?? 'Resend Local Mail')

  const menu = deps.buildMenu([
    { label: '显示窗口', click: () => deps.onShowWindow() },
    { label: '立即同步', click: () => deps.onSyncNow() },
    {
      label: '打开数据目录',
      click: () => {
        void deps
          .openPath(deps.userDataDir)
          .then((errorMessage) => {
            if (errorMessage.length > 0) {
              deps.logger?.warn({
                operation: 'tray.openDataDir',
                message: errorMessage,
              })
            }
          })
          .catch((error: unknown) => {
            deps.logger?.warn({
              operation: 'tray.openDataDir',
              message: error instanceof Error ? error.message : String(error),
            })
          })
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => deps.onQuit() },
  ])

  tray.setContextMenu(menu)
  tray.on('click', () => deps.onShowWindow())
  tray.on('double-click', () => deps.onShowWindow())

  return {
    destroy() {
      tray.destroy()
    },
  }
}
