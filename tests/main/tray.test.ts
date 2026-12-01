import { describe, expect, it, vi } from 'vitest'
import { createAppLifecycle, type LifecycleWindow } from '../../src/main/lifecycle'
import {
  createAppTray,
  TRAY_ICON_DATA_URL,
  type TrayLike,
  type TrayMenuItem,
} from '../../src/main/tray'

/**
 * D-05: System tray menu & close-to-tray lifecycle.
 *
 * Verifies:
 *  - Tray menu contains: 显示窗口、立即同步、打开数据目录、退出;
 *  - Clicking "打开数据目录" calls `openPath(userDataDir)` directly in main process (no IPC);
 *  - Clicking tray icon restores the window;
 *  - `closeToTray=true` prevents close, hides window, and keeps process alive;
 *  - `closeToTray=false` allows close and exits on `window-all-closed`;
 *  - Tray "退出" sets quitting and calls `quit()` even when `closeToTray=true`.
 */
function makeWindow(): LifecycleWindow & { hidden: boolean; focused: boolean; minimized: boolean } {
  const win = {
    hidden: false,
    focused: false,
    minimized: false,
    isMinimized: () => win.minimized,
    restore: vi.fn(() => {
      win.minimized = false
    }),
    show: vi.fn(() => {
      win.hidden = false
    }),
    focus: vi.fn(() => {
      win.focused = true
    }),
    hide: vi.fn(() => {
      win.hidden = true
    }),
  }
  return win
}

describe('tray · menu and actions (D-05)', () => {
  it('builds the four required menu items and opens userData directly without IPC', () => {
    let capturedMenu: TrayMenuItem[] = []
    const listeners = new Map<string, () => void>()
    const trayMock: TrayLike = {
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      on: (event, listener) => {
        listeners.set(event, listener)
      },
      destroy: vi.fn(),
    }

    const openPath = vi.fn(async () => '')
    const onShowWindow = vi.fn()
    const onSyncNow = vi.fn()
    const onQuit = vi.fn()

    const tray = createAppTray({
      createTray: (icon) => {
        expect(icon).toBe(TRAY_ICON_DATA_URL)
        const base64 = icon.replace('data:image/png;base64,', '')
        const bytes = Buffer.from(base64, 'base64')
        // Verify PNG magic signature.
        expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        return trayMock
      },
      buildMenu: (template) => {
        capturedMenu = template
        return template
      },
      openPath,
      userDataDir: 'C:\\Users\\test\\AppData\\Roaming\\ResendLocalMail',
      onShowWindow,
      onSyncNow,
      onQuit,
    })

    const labels = capturedMenu
      .filter((item): item is { label: string; click: () => void } => 'label' in item)
      .map((item) => item.label)
    expect(labels).toEqual(['显示窗口', '立即同步', '打开数据目录', '退出'])

    const findItem = (label: string) =>
      capturedMenu.find(
        (item): item is { label: string; click: () => void } => 'label' in item && item.label === label,
      )!

    findItem('显示窗口').click()
    expect(onShowWindow).toHaveBeenCalledTimes(1)

    findItem('立即同步').click()
    expect(onSyncNow).toHaveBeenCalledTimes(1)

    findItem('打开数据目录').click()
    expect(openPath).toHaveBeenCalledWith('C:\\Users\\test\\AppData\\Roaming\\ResendLocalMail')

    listeners.get('click')?.()
    expect(onShowWindow).toHaveBeenCalledTimes(2)

    findItem('退出').click()
    expect(onQuit).toHaveBeenCalledTimes(1)

    tray.destroy()
    expect(trayMock.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('lifecycle · closeToTray vs exit mode', () => {
  it('hides the window and keeps process alive when closeToTray is true', () => {
    const win = makeWindow()
    const quit = vi.fn()
    const onWindowHidden = vi.fn()
    const onWindowShown = vi.fn()
    const lifecycle = createAppLifecycle({
      settings: { get: () => ({ closeToTray: true }) },
      getWindow: () => win,
      onWindowHidden,
      onWindowShown,
      quit,
      platform: 'win32',
    })

    const preventDefault = vi.fn()
    lifecycle.handleWindowClose({ preventDefault })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(onWindowHidden).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()

    lifecycle.handleWindowAllClosed()
    expect(quit).not.toHaveBeenCalled()

    // Tray click / show restores and focuses the hidden window.
    win.minimized = true
    lifecycle.restoreWindow()
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(onWindowShown).toHaveBeenCalledTimes(1)
  })

  it('closes and quits immediately when closeToTray is false', () => {
    const win = makeWindow()
    const quit = vi.fn()
    const lifecycle = createAppLifecycle({
      settings: { get: () => ({ closeToTray: false }) },
      getWindow: () => win,
      quit,
      platform: 'win32',
    })

    const preventDefault = vi.fn()
    lifecycle.handleWindowClose({ preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()

    lifecycle.handleWindowAllClosed()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('allows closing and quits when requestQuit is triggered from tray', () => {
    const win = makeWindow()
    const quit = vi.fn()
    const lifecycle = createAppLifecycle({
      settings: { get: () => ({ closeToTray: true }) },
      getWindow: () => win,
      quit,
      platform: 'win32',
    })

    lifecycle.requestQuit()
    expect(lifecycle.isQuitting()).toBe(true)
    expect(quit).toHaveBeenCalledTimes(1)

    const preventDefault = vi.fn()
    lifecycle.handleWindowClose({ preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
  })
})
