import type { AppSettings } from '../../../shared/schemas/settings'
import type { SyncRunOutcome } from './runner'

/**
 * Sync scheduling (B-13).
 *
 * Three intervals and two switches, all read from settings on every tick so a
 * change takes effect in the running app rather than at the next launch:
 *
 *  - **可见 60s** — `pollVisibleSeconds`;
 *  - **失焦 5min** — `pollBackgroundSeconds`, where **0 means "do not poll"**
 *    (`docs/v1-scope.md` §5). That is a value, not an absence: falling back to a
 *    default here would poll a window the user asked to be left alone;
 *  - **启动立即** — `syncOnLaunch`;
 *  - **每日一次 full** — `dailyFullScan`, decided by comparing the local calendar
 *    day of the last full pass against today's.
 *
 * Two structural decisions:
 *
 *  1. **Only one timer is armed at a time, for the current interval.** A settings write
 *     or a focus change re-arms it, so the *new* interval governs the next wait instead
 *     of waiting for the next launch. That deliberately *does* replace a wait already in
 *     flight — which is the behaviour `tests/core/scheduler.test.ts` asserts, because
 *     the alternative is a change to 10 seconds sitting behind a 60-second wait the user
 *     can no longer see.
 *  2. **Clock and timers are injected.** `docs/v1-implementation-spec.md` B-13 asks
 *     for a fake clock; without one, "失焦 5 分钟" is untestable and "跨日" needs a
 *     machine left running overnight.
 *
 * The scheduler does not know what a sync is: it takes a `run` function. That keeps
 * B-14's startup compensation as the only thing that decides which *kind* of pass to
 * run first, instead of two modules each having an opinion.
 */

/** The scheduling surface the app provides (the settings store satisfies it). */
export interface SettingsSource {
  get(): AppSettings
  /** Notifies after every write, so a changed interval is picked up mid-run. */
  subscribe(listener: (settings: AppSettings) => void): () => void
}

/** Timers, injected so tests are deterministic. Mirrors the `setTimeout` surface. */
export interface SchedulerClock {
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const handle = setTimeout(run, ms)
    // A pending poll must never be the reason the process stays alive.
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export interface SchedulerLogger {
  warn(fields: { operation: string; message?: string }): void
}

export interface SyncSchedulerOptions {
  settings: SettingsSource
  /** What one pass does. The scheduler never inspects the archive itself. */
  run(options: { full: boolean }): Promise<SyncRunOutcome>
  /** Injected for tests. Defaults to the real timers. */
  clock?: SchedulerClock
  /** Injected wall clock, for the daily-full decision. Defaults to the real time. */
  now?: () => Date
  /** Whether the window starts focused. Defaults to `true`. */
  initialFocus?: boolean
  logger?: SchedulerLogger | undefined
  /**
   * Called every time the next tick is armed, with the due time (or `null` when
   * polling stopped).
   *
   * Exists so the status report can show an honest countdown (§8's "429 显示重试
   * 倒计时") instead of restating the configured interval and hoping. The scheduler
   * is the only thing that knows when it will actually fire.
   */
  onArm?: ((dueAt: number | null) => void) | undefined
}

export interface StartOptions {
  /**
   * Run the first pass as a full scan.
   *
   * Decided by B-14's `planStartupSync`, which is the only thing that knows whether
   * the local id set can be trusted. Passing it in keeps "which pass first" in one
   * place.
   */
  startupFull?: boolean
}

export interface SyncScheduler {
  /** Begins scheduling. Idempotent: a second call only re-arms. */
  start(options?: StartOptions): void
  /** Stops the timer. Any in-flight run is allowed to finish. */
  stop(): void
  /**
   * Tells the scheduler whether the window is focused.
   *
   * On regaining focus it also syncs right away: a user who tabs back after five
   * minutes should not wait up to another five for mail they can see arriving.
   */
  setFocused(focused: boolean): void
  /** The interval that will be used for the next wait, in milliseconds. */
  currentIntervalMs(): number
  /** Whether a run is in flight. */
  isRunning(): boolean
}

/** Local calendar day, in the user's own timezone (`Resend Local Mail Client 技术设计案.md` §4.2). */
function dayKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function createSyncScheduler(options: SyncSchedulerOptions): SyncScheduler {
  const clock = options.clock ?? realClock
  const now = options.now ?? (() => new Date())
  const logger = options.logger

  let focused = options.initialFocus ?? true
  let timer: { handle: unknown } | null = null
  let running = false
  let started = false
  /**
   * The local day a full pass last served.
   *
   * Set to *today* on `start()`, which is the load-bearing part: whether the launch
   * pass was full is B-14's decision, and it has already happened (or is about to
   * fail for its own reason). If this started as `null`, the first scheduled tick
   * would always be a full scan, and since every launch arms a tick, six restarts
   * in an hour would mean six full scans of the whole account. The daily rule is
   * about the calendar rolling over — not about the process starting.
   */
  let lastFullDay: string | null = null
  let unsubscribe: (() => void) | null = null

  /** The wait for the current focus state, or `null` when polling is off. */
  function intervalFor(settings: AppSettings): number | null {
    const seconds = focused ? settings.pollVisibleSeconds : settings.pollBackgroundSeconds
    // 0 is "do not poll while unfocused" (§5). Returning `null` rather than a huge
    // number keeps "no timer" observable.
    if (seconds <= 0) return null
    return seconds * 1_000
  }

  function clearTimer(): void {
    if (timer === null) return
    clock.clearTimeout(timer.handle)
    timer = null
  }
  /** Arms the next pass for the interval the *current* settings ask for. */
  function arm(): void {
    clearTimer()
    if (!started) return
    const settings = options.settings.get()
    const interval = intervalFor(settings)
    if (interval === null) {
      options.onArm?.(null)
      return
    }
    timer = { handle: clock.setTimeout(onTick, interval) }
    // The wall clock is what a countdown is measured against; the timer clock is
    // only a scheduling primitive and may be a fake in tests.
    options.onArm?.(now().getTime() + interval)
  }

  /**
   * True when the calendar day has changed since the last full pass.
   *
   * Compared as a local day key rather than as an elapsed 24 hours: "每日一次" is a
   * calendar statement, so a machine that is asleep at midnight must still run the
   * scan on waking, and one that restarts six times in an hour must not run six.
   */
  function isNewDay(): boolean {
    if (!options.settings.get().dailyFullScan) return false
    return lastFullDay !== dayKey(now())
  }

  function onTick(): void {
    timer = null
    if (!started) return
    if (running) {
      // Overlapping passes would interleave `sync_state` writes and fetch the same
      // detail twice. Skipping the tick is cheaper than queueing it.
      arm()
      return
    }

    const full = isNewDay()
    if (full) lastFullDay = dayKey(now())
    void execute(full)
  }

  async function execute(full: boolean): Promise<void> {
    if (running) return
    running = true
    try {
      await options.run({ full })
    } catch (error) {
      // A thrown run is a bug or a closed database, not a user-visible condition;
      // the runner already records typed failures in `sync_state`. What matters
      // here is that polling survives it.
      logger?.warn({
        operation: 'scheduler.run',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      running = false
      // Re-arm *after* the run: a run that took longer than the interval must not
      // fire immediately on completion.
      if (started) arm()
    }
  }

  /** Re-arms on a settings change, so a new interval applies from the next wait. */
  function onSettingsChanged(): void {
    if (started) arm()
  }

  return {
    start(startOptions) {
      const alreadyStarted = started
      started = true
      // Claim today for the daily rule. The launch pass itself is B-14's decision
      // (it may be full, or it may be skipped entirely when `syncOnLaunch` is off);
      // what must not happen is the first scheduled tick re-running a full scan
      // seconds later, or every restart doing one.
      lastFullDay = dayKey(now())

      if (!alreadyStarted) {
        unsubscribe = options.settings.subscribe(onSettingsChanged)
      }

      const settings = options.settings.get()
      if (!alreadyStarted && settings.syncOnLaunch) {
        // "启动立即" (§4.2). The kind of pass is the caller's answer, defaulting to
        // the cheap one.
        void execute(startOptions?.startupFull === true)
        return
      }

      arm()
    },

    stop() {
      started = false
      clearTimer()
      options.onArm?.(null)
      unsubscribe?.()
      unsubscribe = null
    },

    setFocused(next) {
      const wasFocused = focused
      focused = next
      if (wasFocused === next) return

      if (!started) return
      // Re-arm for the new interval rather than letting the old wait finish: a user
      // who just unfocused should not be polled at the visible rate until the
      // current wait expires.
      arm()

      if (next) {
        // Focus regained: run now instead of waiting out a background interval.
        if (!running) void execute(false)
      }
    },

    currentIntervalMs() {
      const interval = intervalFor(options.settings.get())
      return interval ?? 0
    },

    isRunning() {
      return running
    },
  }
}
