import { describe, expect, it, vi } from 'vitest'
import { createSyncScheduler } from '../../src/main/core/sync/scheduler'
import { createFakeClock } from './fake-clock'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import type { AppSettings } from '../../src/shared/schemas/settings'

/**
 * B-13: when the app syncs, and how the three intervals and two switches change it.
 *
 * Every assertion here is about a *decision*, so the clock and the timers are both
 * injected. That is what makes "可见 60s / 失焦 5min / 启动立即 / 每日一次 full" and
 * "settings 改值后下一轮生效" testable without a test that sleeps for five minutes
 * and hopes.
 *
 * The ticket's specific lines:
 *  - 可见/失焦切换后间隔变化;
 *  - 启动立即触发;
 *  - 跨日触发一次 full;
 *  - settings 改值后下一轮生效;
 *  - `pollBackgroundSeconds=0` 时失焦不轮询.
 *
 * Two design choices are visible in the API and worth naming:
 *
 *  - **The timer is armed for the *current* interval only.** A change to the
 *    interval re-arms it on the next tick rather than rescheduling an in-flight
 *    wait; the alternative would make a six-second wait outlive a change to ten
 *    seconds.
 *  - **Focus is pushed in, not read from `document`.** The scheduler lives in the
 *    main process, which never touches the DOM.
 */

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...overrides }
}

interface HarnessOptions {
  initial?: AppSettings
  /**
   * Simulated wall clock, as a **local** `Date`.
   *
   * Local on purpose: "每日一次" is a calendar statement about the user's own day
   * (`Resend Local Mail Client 技术设计案.md` §4.2), so the fixtures have to be built in local time or the
   * test would pass or fail depending on which timezone the machine is in.
   */
  startDate?: Date
}

function harness(options: HarnessOptions = {}) {
  const clock = createFakeClock()
  let current = options.initial ?? settings()
  let wall = options.startDate ?? new Date(2026, 10, 7, 12, 0, 0)
  const runs: { full: boolean; at: string }[] = []
  const listeners = new Set<(next: AppSettings) => void>()
  let inFlight = 0

  const scheduler = createSyncScheduler({
    clock,
    settings: {
      get: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    // A run records when it started and how far the wall clock had moved. The
    // scheduler owns "what time is it" for the daily decision, so this is the
    // wall clock the scheduler was given.
    run: async (options) => {
      inFlight += 1
      runs.push({ full: options.full === true, at: wall.toISOString() })
      await Promise.resolve()
      inFlight -= 1
      return { inserted: 0, scanned: 0, failed: 0, state: 'ok' as const, error: null }
    },
    now: () => wall,
    initialFocus: true,
  })

  return {
    clock,
    scheduler,
    runs,
    inFlight: () => inFlight,
    /** Moves the simulated wall clock (not the timer clock). */
    setWall(date: Date) {
      wall = date
    },
    /** Applies a settings patch the way the store would. */
    applySettings(patch: Partial<AppSettings>) {
      current = { ...current, ...patch }
      for (const listener of listeners) listener(current)
    },
  }
}

describe('scheduler · launch', () => {
  it('syncs immediately when syncOnLaunch is on', async () => {
    // §4.2: 启动同步 = 立即. "30 秒内出现" depends on this: waiting one interval
    // first would put a fresh mail 60s out.
    const h = harness({ initial: settings({ syncOnLaunch: true }) })
    h.scheduler.start()
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))

    expect(h.runs).toHaveLength(1)
    expect(h.runs[0]?.full).toBe(false)
  })

  it('does not sync at launch when the switch is off, but still schedules', async () => {
    // The switch turns off the *launch* pass, not polling: a user who dislikes a
    // burst of requests on startup still expects the app to stay current.
    const h = harness({ initial: settings({ syncOnLaunch: false }) })
    h.scheduler.start()
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))

    expect(h.runs).toHaveLength(0)
    expect(h.clock.pending()).toBe(1)
  })

  it('runs a full scan at launch when the previous round failed', async () => {
    // B-14's compensation, driven through the scheduler so the two cannot disagree
    // about which pass to run.
    const h = harness()
    h.scheduler.start({ startupFull: true })
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))

    expect(h.runs[0]?.full).toBe(true)
  })
})

describe('scheduler · the visible interval', () => {
  it('syncs every pollVisibleSeconds while focused', async () => {
    const h = harness({ initial: settings({ pollVisibleSeconds: 60 }) })
    h.scheduler.start({ startupFull: false })
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(1)

    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(2)
  })

  it('honours a changed interval from the next wait, not retroactively', async () => {
    // "settings 改值后下一轮生效". A settings write re-arms the timer, so the wait in
    // flight is replaced — but the *run* that follows uses the new interval for the
    // wait after it. What must not happen is the change being ignored until the next
    // launch, which is what a settings read hoisted out of the tick would do.
    const h = harness({ initial: settings({ pollVisibleSeconds: 60 }) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.applySettings({ pollVisibleSeconds: 10 })
    expect(h.scheduler.currentIntervalMs()).toBe(10_000)

    // The replaced wait is now 10s, so nothing fires before then.
    await h.clock.advance(9_000)
    expect(h.runs).toHaveLength(0)
    await h.clock.advance(1_000)
    expect(h.runs).toHaveLength(1)

    // And the next wait is 10s as well, not 60s.
    await h.clock.advance(10_000)
    expect(h.runs).toHaveLength(2)
    await h.clock.advance(10_000)
    expect(h.runs).toHaveLength(3)
  })
})

describe('scheduler · focus changes', () => {
  it('switches to pollBackgroundSeconds when the window loses focus', async () => {
    const h = harness({ initial: settings({ pollVisibleSeconds: 60, pollBackgroundSeconds: 300 }) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.scheduler.setFocused(false)
    // Re-arms for the background interval instead of waiting out the visible one.
    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(0)
    await h.clock.advance(240_000)
    expect(h.runs).toHaveLength(1)
  })

  it('switches back to the visible interval when focus returns', async () => {
    const h = harness({ initial: settings({ pollVisibleSeconds: 60, pollBackgroundSeconds: 300 }) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.scheduler.setFocused(false)
    await h.clock.advance(10_000)
    h.scheduler.setFocused(true)

    // The 300s wait is dropped; the next run is 60s after the focus change.
    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(1)
  })

  it('syncs on regaining focus instead of waiting out the background interval', async () => {
    // Otherwise a user who tabs back after five minutes waits up to another five
    // to see the mail that arrived while they were away.
    const h = harness({ initial: settings({ pollVisibleSeconds: 60, pollBackgroundSeconds: 300 }) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.scheduler.setFocused(false)
    await h.clock.advance(5_000)
    h.scheduler.setFocused(true)
    await new Promise((resolve) => setImmediate(resolve))

    expect(h.runs).toHaveLength(1)
  })

  it('stops polling entirely when pollBackgroundSeconds is 0', async () => {
    // §5: 0 means "do not poll while unfocused". It is a value, not an absence, so
    // the scheduler must not fall back to a default.
    const h = harness({ initial: settings({ pollVisibleSeconds: 60, pollBackgroundSeconds: 0 }) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.scheduler.setFocused(false)
    await h.clock.advance(60 * 60 * 1_000)

    expect(h.runs).toHaveLength(0)
    expect(h.clock.pending()).toBe(0)

    // Focus returns: polling resumes.
    h.scheduler.setFocused(true)
    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(1)
  })

  it('does not poll while a sync is still running', async () => {
    // Overlapping runs would interleave `sync_state` writes and duplicate detail
    // calls for the same mail. Skipping the tick is the cheap answer.
    const clock = createFakeClock()
    const pending: (() => void)[] = []
    const runs: boolean[] = []
    const scheduler = createSyncScheduler({
      clock,
      settings: {
        get: () => settings({ pollVisibleSeconds: 60 }),
        subscribe: () => () => {},
      },
      run: async () => {
        runs.push(true)
        await new Promise<void>((resolve) => {
          pending.push(resolve)
        })
        return { inserted: 0, scanned: 0, failed: 0, state: 'ok' as const, error: null }
      },
      now: () => new Date('2026-11-07T12:00:00.000Z'),
      initialFocus: true,
    })

    scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    expect(runs).toHaveLength(1)

    // A second tick arrives while the first is blocked.
    await clock.advance(60_000)
    expect(runs).toHaveLength(1)

    pending[0]?.()
    await new Promise((resolve) => setImmediate(resolve))
    // And the schedule continues afterwards.
    await clock.advance(60_000)
    expect(runs).toHaveLength(2)
  })
})

describe('scheduler · the daily full scan', () => {
  it('runs one full scan when the calendar day changes', async () => {
    const h = harness({
      initial: settings({ dailyFullScan: true, pollVisibleSeconds: 60 }),
      startDate: new Date(2026, 10, 7, 23, 0, 0),
    })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    // 23:00 → 00:01 is a new local day; the next tick must be the full scan.
    h.setWall(new Date(2026, 10, 8, 0, 1, 0))
    await h.clock.advance(60_000)

    expect(h.runs).toHaveLength(1)
    expect(h.runs[0]?.full).toBe(true)

    // And only once: the following tick goes back to incremental.
    await h.clock.advance(60_000)
    expect(h.runs).toHaveLength(2)
    expect(h.runs[1]?.full).toBe(false)
  })

  it('never runs the daily scan when the switch is off', async () => {
    const h = harness({ initial: settings({ dailyFullScan: false }), startDate: new Date(2026, 10, 7, 23, 0, 0) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    h.setWall(new Date(2026, 10, 9, 0, 1, 0))
    await h.clock.advance(60_000)
    await h.clock.advance(60_000)

    expect(h.runs.every((run) => !run.full)).toBe(true)
  })

  it('does not run a second full scan on the same day', async () => {
    const h = harness({ initial: settings({ dailyFullScan: true }), startDate: new Date(2026, 10, 7, 12, 0, 0) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    h.runs.length = 0

    // Same calendar day: every tick is incremental.
    await h.clock.advance(60_000)
    await h.clock.advance(60_000)

    expect(h.runs.every((run) => !run.full)).toBe(true)
  })

  it('treats the very first tick as having no previous day to compare', async () => {
    // A fresh launch has no "last full" date; without this the first tick after a
    // restart would always be a full scan, which is B-14's job to decide, not this.
    const h = harness({ initial: settings({ dailyFullScan: true }), startDate: new Date(2026, 10, 7, 12, 0, 0) })
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))

    await h.clock.advance(60_000)
    expect(h.runs[0]?.full).toBe(false)
  })
})

describe('scheduler · lifecycle', () => {
  it('stops arming timers after stop()', async () => {
    const h = harness()
    h.scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))

    h.scheduler.stop()
    expect(h.clock.pending()).toBe(0)

    await h.clock.advance(10 * 60 * 1_000)
    expect(h.runs).toHaveLength(1)
  })

  it('reports failures instead of letting a rejected run kill the schedule', async () => {
    // A sync that throws (a bug, a closed database) must not turn polling off until
    // the next launch.
    const clock = createFakeClock()
    const fails = vi.fn(async () => {
      throw new Error('database is closed')
    })
    const scheduler = createSyncScheduler({
      clock,
      settings: { get: () => settings({ pollVisibleSeconds: 60 }), subscribe: () => () => {} },
      run: fails,
      now: () => new Date('2026-11-07T12:00:00.000Z'),
      initialFocus: true,
      logger: { warn: () => {} },
    })

    scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))
    expect(fails).toHaveBeenCalledTimes(1)

    await clock.advance(60_000)
    expect(fails).toHaveBeenCalledTimes(2)
  })
})
