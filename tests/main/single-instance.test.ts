import { describe, expect, it, vi } from 'vitest'
import { acquireSingleInstance, focusMainWindow } from '../../src/main/single-instance'

describe('acquireSingleInstance', () => {
  it('keeps the first process running when it gets the lock', () => {
    const focusWindow = vi.fn()
    const quit = vi.fn()

    expect(
      acquireSingleInstance({
        requestLock: () => true,
        focusWindow,
        quit,
      }),
    ).toBe(true)

    expect(focusWindow).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('wakes the existing window and quits when the lock is already held', () => {
    const focusWindow = vi.fn()
    const quit = vi.fn()

    expect(
      acquireSingleInstance({
        requestLock: () => false,
        focusWindow,
        quit,
      }),
    ).toBe(false)

    expect(focusWindow).toHaveBeenCalledTimes(1)
    expect(quit).toHaveBeenCalledTimes(1)
  })
})

describe('focusMainWindow', () => {
  it('restores, shows and focuses an existing window', () => {
    const window = {
      isMinimized: () => true,
      isFocused: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    }

    expect(focusMainWindow(window)).toBe(true)
    expect(window.restore).toHaveBeenCalledTimes(1)
    expect(window.show).toHaveBeenCalledTimes(1)
    expect(window.focus).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the window is not created yet', () => {
    expect(focusMainWindow(null)).toBe(false)
  })
})
