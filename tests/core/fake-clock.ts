import type { SchedulerClock } from '../../src/main/core/sync/scheduler'

/**
 * A deterministic clock for the scheduler tests.
 *
 * Timers are stored rather than handed to `setTimeout`, so a test can jump five
 * minutes in one instruction. That is what makes "失焦 5 分钟" and "跨日触发一次 full"
 * testable at all — the alternatives are a real five-minute sleep or a machine left
 * running overnight.
 *
 * `advance` drains in deadline order and lets each fired callback settle, so a callback
 * that arms another timer within the window runs too; that is how a repeating schedule
 * is exercised rather than just its first tick.
 *
 * A helper module, not a test file: importing it registers nothing.
 */
export interface FakeClock extends SchedulerClock {
  /** Runs every callback whose deadline has passed, advancing the clock. */
  advance(ms: number): Promise<void>
  /** Number of pending timed callbacks. */
  pending(): number
}

export function createFakeClock(): FakeClock {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number; run: () => void }>()

  return {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId
      nextId += 1
      timers.set(id, { at: now + ms, run })
      return id
    },
    clearTimeout(id) {
      timers.delete(id as number)
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)
        const first = due[0]
        if (first === undefined) break
        const [id, timer] = first
        timers.delete(id)
        now = timer.at
        timer.run()
        // Let the async run settle before the next deadline fires.
        await Promise.resolve()
        await new Promise((resolve) => setImmediate(resolve))
      }
      now = target
    },
    pending() {
      return timers.size
    },
  }
}
