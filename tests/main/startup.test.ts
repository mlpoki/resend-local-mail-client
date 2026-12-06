import { describe, expect, it, vi } from 'vitest'
import { applyLaunchOnStartup } from '../../src/main/startup'

describe('launchOnStartup', () => {
  it('does not touch login item settings in dev mode', () => {
    const setLoginItemSettings = vi.fn()

    const result = applyLaunchOnStartup(true, {
      isPackaged: false,
      platform: 'win32',
      execPath: 'D:\\repo\\node_modules\\electron\\dist\\electron.exe',
      setLoginItemSettings,
    })

    expect(result).toEqual({ applied: false, reason: 'dev' })
    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('enables and disables login item with current execPath when packaged on win32', () => {
    const setLoginItemSettings = vi.fn()
    const execPath = 'C:\\Program Files\\Resend Local Mail\\Resend Local Mail.exe'

    expect(
      applyLaunchOnStartup(true, {
        isPackaged: true,
        platform: 'win32',
        execPath,
        setLoginItemSettings,
      }),
    ).toEqual({ applied: true })
    expect(setLoginItemSettings).toHaveBeenNthCalledWith(1, {
      openAtLogin: true,
      path: execPath,
    })

    expect(
      applyLaunchOnStartup(false, {
        isPackaged: true,
        platform: 'win32',
        execPath,
        setLoginItemSettings,
      }),
    ).toEqual({ applied: true })
    expect(setLoginItemSettings).toHaveBeenNthCalledWith(2, {
      openAtLogin: false,
      path: execPath,
    })
  })

  it.each([true, false])('preserves the installed login item from portable mode (enabled: %s)', (enabled) => {
    const setLoginItemSettings = vi.fn()

    const result = applyLaunchOnStartup(enabled, {
      isPackaged: true,
      isPortable: true,
      platform: 'win32',
      execPath: 'C:\\Temp\\Resend Local Mail.exe',
      setLoginItemSettings,
    })

    expect(result).toEqual({ applied: false, reason: 'portable' })
    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('skips on non-win32 platforms', () => {
    const setLoginItemSettings = vi.fn()

    const result = applyLaunchOnStartup(true, {
      isPackaged: true,
      platform: 'linux',
      execPath: '/usr/bin/resend-mail',
      setLoginItemSettings,
    })

    expect(result).toEqual({ applied: false, reason: 'unsupported-platform' })
    expect(setLoginItemSettings).not.toHaveBeenCalled()
  })
})
