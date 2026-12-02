import type { AppSettings } from './schemas/settings'

/**
 * The settings from `docs/v1-scope.md` §5, with the defaults and ranges
 * that live *outside* any one process.
 *
 * Shared rather than kept in `main/` because the renderer needs the same numbers:
 * a settings form that offers 1–999 while the main process clamps to 10–600 would
 * let the user save a value the app silently rewrites. One table, both sides.
 *
 * `pollBackgroundSeconds = 0` is a *value*, not an absence: it means "do not poll
 * while unfocused" (`docs/v1-scope.md` §5). Anything that reads this table has to
 * keep 0 distinct from "unset" — the default is 60 (ADR-0005 2026-12-01 revision).
 */
export interface SettingsRange {
  readonly min: number
  readonly max: number
}

/** Inclusive bounds, per field. Booleans and enums have no range and are absent here. */
export const SETTINGS_RANGES = {
  pollVisibleSeconds: { min: 10, max: 600 },
  pollBackgroundSeconds: { min: 0, max: 1_800 },
} as const satisfies Record<'pollVisibleSeconds' | 'pollBackgroundSeconds', SettingsRange>

/**
 * Default settings.
 *
 * `pollVisibleSeconds` defaults to 10s to satisfy §9's 30s arrival SLA.
 * `pollBackgroundSeconds` defaults to 60s (ADR-0005 2026-12-01 revision) to keep
 * tray-hidden notifications timely without matching foreground polling cost.
 */
export const DEFAULT_SETTINGS: AppSettings = {
  pollVisibleSeconds: 10,
  pollBackgroundSeconds: 60,
  syncOnLaunch: true,
  dailyFullScan: true,
  closeToTray: false,
  launchOnStartup: false,
  notifyOnNewMail: true,
  notifyOnlyWhenHidden: true,
  notifySound: 'system',
  autoDownloadAttachments: false,
}

/** Notification fallback notice shared by main-process notifier and renderer store. */
export const CUSTOM_SOUND_FALLBACK_REASON =
  '自定义通知音效文件已失效或不可读，已自动回落为系统音效。'

/** One-way main-to-renderer push channel names forwarded by preload. */
export const APP_EVENT_CHANNELS = {
  navigate: 'app:navigate',
  playSound: 'app:play-sound',
} as const

/** DOM CustomEvent names dispatched onto `window` by preload. */
export const RENDERER_EVENT_NAMES = {
  navigate: 'mail-app:navigate',
  playSound: 'mail-app:play-sound',
} as const

/** Clamps one numeric setting into its documented range. */
export function clampSetting(key: keyof typeof SETTINGS_RANGES, value: number): number {
  const range = SETTINGS_RANGES[key]
  // `Math.trunc` first: 59.9 seconds is minute-granularity polling, and storing a
  // fraction would make the clamp boundary depend on rounding order.
  const truncated = Math.trunc(value)
  return Math.min(range.max, Math.max(range.min, truncated))
}
