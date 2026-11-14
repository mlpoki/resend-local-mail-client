import { z } from 'zod'

export const syncRunInput = z.strictObject({
  full: z.boolean().optional(),
})

export type SyncRunInput = z.infer<typeof syncRunInput>

/**
 * The four states `sync.status` can report, and the reason they exist as four.
 *
 * `Resend Local Mail Client 技术设计案.md` §4.3 forbids presenting these as one thing, and B-13's
 * acceptance says each must render independently:
 *
 *  - `idle` — never attempted. A fresh install. Distinct from "synced nothing".
 *  - `syncing` — a round is running right now.
 *  - `ok` — the last round finished.
 *  - `failed` — the last round did not finish.
 *
 * `gap` is deliberately **not** a state here: "存在未验证的历史缺口" is derived by the
 * renderer from `lastSuccessAt` versus a failed attempt, because only the UI knows
 * what it is willing to claim. See `src/renderer/components/sync-status.ts`.
 */
export const SYNC_STATES = ['idle', 'syncing', 'ok', 'failed'] as const
export type SyncViewState = (typeof SYNC_STATES)[number]

export interface SyncStatusReport {
  state: SyncViewState
  /** ISO time of the last finished round, or `null` if none ever finished. */
  lastSuccessAt: string | null
  /** ISO time of the last attempt that started, running or finished. */
  lastAttemptAt: string | null
  /** The last round's failure, for the copy and the countdown. */
  error: { code: string; message: string } | null
  /**
   * Whether at least one receiving channel exists.
   *
   * `null` = not known (the domain list has not loaded). Kept on this report rather
   * than fetched separately so the inbox cannot render "no mail yet" while the
   * sender of the report thinks it already checked (B-13, A-10).
   */
  receiving: boolean | null
  /** Rows in the archive, so "已同步但暂无来信" is a fact and not a guess. */
  mailCount: number
  /** The interval the scheduler will use next, in seconds; `0` = not polling. */
  nextPollSeconds: number
  /** Seconds until the next automatic attempt, or `null` when none is scheduled. */
  retryInSeconds: number | null
}
