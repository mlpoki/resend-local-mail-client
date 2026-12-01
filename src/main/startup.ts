/**
 * Launch-on-startup management for Windows (`HKCU\...\Run` via Electron's `setLoginItemSettings`).
 *
 * Disabled in development mode (`!isPackaged`) so `electron.exe` is never registered
 * in the developer's Windows Run key (`docs/v1-scope.md` §5).
 */
export interface StartupDeps {
  isPackaged: boolean
  platform?: NodeJS.Platform
  execPath: string
  setLoginItemSettings: (options: { openAtLogin: boolean; path: string }) => void
}

export type StartupApplyResult =
  | { applied: true }
  | { applied: false; reason: 'dev' | 'unsupported-platform' }

export function applyLaunchOnStartup(
  enabled: boolean,
  deps: StartupDeps,
): StartupApplyResult {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') {
    return { applied: false, reason: 'unsupported-platform' }
  }
  if (!deps.isPackaged) {
    return { applied: false, reason: 'dev' }
  }

  deps.setLoginItemSettings({
    openAtLogin: enabled,
    path: deps.execPath,
  })
  return { applied: true }
}
