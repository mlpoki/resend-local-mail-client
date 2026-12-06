/**
 * Launch-on-startup management for Windows (`HKCU\...\Run` via Electron's `setLoginItemSettings`).
 *
 * Only the installed app manages its Windows Run entry. The development
 * runtime and the portable app must leave the installed entry alone.
 */
export interface StartupDeps {
  isPackaged: boolean
  isPortable?: boolean
  platform?: NodeJS.Platform
  execPath: string
  setLoginItemSettings: (options: { openAtLogin: boolean; path: string }) => void
}

export type StartupApplyResult =
  | { applied: true }
  | { applied: false; reason: 'dev' | 'portable' | 'unsupported-platform' }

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
  if (deps.isPortable) {
    return { applied: false, reason: 'portable' }
  }

  deps.setLoginItemSettings({
    openAtLogin: enabled,
    path: deps.execPath,
  })
  return { applied: true }
}
