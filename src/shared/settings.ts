import type { AppSettings } from './schemas/settings'

/**
 * The five settings from `docs/v1-scope.md` §5, with the defaults and ranges
 * that live *outside* any one process.
 *
 * Shared rather than kept in `main/` because the renderer needs the same numbers:
 * a settings form that offers 1–999 while the main process clamps to 10–600 would
 * let the user save a value the app silently rewrites. One table, both sides.
 *
 * `pollBackgroundSeconds = 0` is a *value*, not an absence: it means "do not poll
 * while unfocused" (`docs/v1-scope.md` §5). Anything that reads this table has to
 * keep 0 distinct from "unset" — the default is 300.
 */
export interface SettingsRange {
  readonly min: number
  readonly max: number
}

/** Inclusive bounds, per field. Booleans have no range and are absent here. */
export const SETTINGS_RANGES = {
  pollVisibleSeconds: { min: 10, max: 600 },
  pollBackgroundSeconds: { min: 0, max: 1_800 },
} as const satisfies Record<'pollVisibleSeconds' | 'pollBackgroundSeconds', SettingsRange>

/**
 * The five fields' defaults.
 *
 * Four are §5's; `pollVisibleSeconds` is a **deliberate, measured deviation** from the
 * design doc's 60s. `docs/v1-scope.md` §9 (line 17 and line 388) requires a real mail to
 * appear within **30 seconds**, and a poll interval bounds that: measured on the real
 * account, `visibleOnApi → rowed` was **57.9 s** at 60 s and **17.5 s** at 10 s
 * (`scripts/measure-latency.mjs`). No 60-second configuration can meet §9, so the
 * default follows the acceptance criterion rather than the suggestion — `docs/v1-scope.md`
 * §5 only pins the *range* (10–600), which both values satisfy.
 *
 * 10 s is the range minimum, i.e. the cheapest interval that makes the promise true; the
 * user can still raise it to 600 s in settings.
 */
export const DEFAULT_SETTINGS: AppSettings = {
  pollVisibleSeconds: 10,
  pollBackgroundSeconds: 300,
  syncOnLaunch: true,
  dailyFullScan: true,
  closeToTray: false,
}

/** Clamps one numeric setting into its documented range. */
export function clampSetting(key: keyof typeof SETTINGS_RANGES, value: number): number {
  const range = SETTINGS_RANGES[key]
  // `Math.trunc` first: 59.9 seconds is minute-granularity polling, and storing a
  // fraction would make the clamp boundary depend on rounding order.
  const truncated = Math.trunc(value)
  return Math.min(range.max, Math.max(range.min, truncated))
}
