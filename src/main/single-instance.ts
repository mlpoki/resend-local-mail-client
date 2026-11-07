/**
 * Single-instance behaviour, split from Electron so the branch can be unit
 * tested: the second process asks for the lock, fails, wakes the first window
 * and exits. The first process keeps running and handles `second-instance`.
 */
export interface SingleInstanceDeps {
  requestLock(): boolean
  focusWindow(): void
  quit(): void
}

export function acquireSingleInstance(deps: SingleInstanceDeps): boolean {
  if (deps.requestLock()) return true
  deps.focusWindow()
  deps.quit()
  return false
}

/** The subset of `BrowserWindow` needed to bring an existing window forward. */
export interface FocusableWindow {
  isMinimized(): boolean
  isFocused(): boolean
  restore(): void
  show(): void
  focus(): void
}

export function focusMainWindow(window: FocusableWindow | null): boolean {
  if (!window) return false
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  return window.isFocused()
}
