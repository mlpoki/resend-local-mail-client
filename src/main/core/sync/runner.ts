import { AppErrorException } from '../../../shared/errors'
import type { MailRepository } from '../../db/mail.repo'
import type { SyncStateRepository } from '../../db/sync-state.repo'
import type { InboundProvider } from '../../resend/provider'
import { oldestNewId, planAfterPage, type WatermarkScanState } from './watermark'

/**
 * The sync executor (B-02): provider pages in, archive rows out.
 *
 * `docs/v1-scope.md` §6.1 fixes the loop and its four rules; ADR-0003 fixes what
 * "already synced" means. This module is where they meet, and every decision below
 * exists because getting it wrong loses mail silently:
 *
 *  1. **One mail's failure never ends the round.** That mail is written as
 *     `sync_status='failed'` (visible as "内容未同步", retryable) and the loop moves
 *     on. A provider hiccup on one message must not stop the other forty.
 *  2. **A page failure is retried three times at 1s / 4s / 16s, then ends the
 *     round as failed.** Retrying is only worthwhile for faults that pass:
 *     a 429, a 5xx, a dropped connection. An `AUTH_INVALID` is retried zero times,
 *     because three retries of a revoked key only delay telling the user.
 *  3. **`sync_state` is advanced only by a round that finished.** This is ADR-0003
 *     taken seriously: if the write failed but the state advanced, the next pass
 *     would treat the gap as already scanned. A failed round therefore records the
 *     failure and leaves `last_success_at` where it was.
 *  4. **The watermark is the local id set**, never a server cursor; the provider's
 *     `after` is only where the next page starts.
 *
 * The retry schedule is injected so a test can assert the 1s/4s/16s intervals as
 * data instead of spending 21 real seconds asleep.
 */

/** Tuning that belongs to the caller, not to the algorithm. */
export interface SyncRunnerOptions {
  provider: InboundProvider
  repository: MailRepository
  syncState: SyncStateRepository
  /**
   * Rows per list request.
   *
   * `docs/v1-scope.md` §6.1's default is 50, inside the API's measured 1..100
   * (V-001 §3). It is an option rather than a constant so a test can page over a
   * three-mail account.
   */
  pageSize?: number
  /** How to wait between page attempts. Defaults to the documented 1s/4s/16s. */
  retry?: RetrySchedule
  logger?: SyncLogger | undefined
}

/** One wait before a page is requested again. */
export interface RetryAttempt {
  /** 1-based: the wait before the *first* retry gets 1. */
  attempt: number
  /** How long to wait, in milliseconds. */
  delayMs: number
  /** The error that caused this retry, so a caller can log it. */
  error: unknown
}

export type RetrySchedule = (attempt: RetryAttempt) => Promise<void>

export interface SyncLogger {
  warn(fields: { operation: string; message?: string; details?: unknown }): void
}

/** Delays from §6.1 rule 2, and how many retries they buy. */
export const PAGE_RETRY_DELAYS_MS = [1_000, 4_000, 16_000] as const

/**
 * The default schedule: `setTimeout` for each documented delay.
 *
 * Deliberately a plain timer and not an exponential helper, because the intervals
 * are a *specification* (1s/4s/16s) rather than a formula that may drift.
 */
const sleepRetry: RetrySchedule = async ({ delayMs }) => {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, delayMs)
    // Never keep the process alive just to wait for a retry.
    timer.unref?.()
  })
}

export interface SyncRunOptions {
  /** Daily compensation scan: ignore the watermark, walk to the end. */
  full?: boolean
}

/**
 * How a round ended.
 *
 * `busy` is not an outcome of a round: it is what a caller is told when it asked for a
 * round while one was already running and the request was refused. It exists as its own
 * value because reporting a refusal as `ok` makes a dropped round indistinguishable
 * from a clean one — and during startup two callers really do race (index.ts's launch
 * pass and the scheduler's first tick).
 */
export type SyncRunState = 'ok' | 'failed' | 'busy'

export interface SyncRunOutcome {
  /** Rows created by this round. */
  inserted: number
  /** List items this round looked at, including the ones it skipped as known. */
  scanned: number
  /** Mails whose detail could not be fetched, and were written as `failed`. */
  failed: number
  state: SyncRunState
  /** Set when `state === 'failed'`: the last error that ended the round. */
  error: { code: string; message: string } | null
  /**
   * The `last_seen_id` hint to record on success.
   *
   * Reported rather than written so `sync_state` has a single owner; absent on a failed
   * or refused round.
   */
  lastSeenId?: string | null
}

export interface SyncRunner {
  run(options?: SyncRunOptions): Promise<SyncRunOutcome>
}

/**
 * Whether retrying this failure can plausibly help.
 *
 * The list is deliberately short and explicit. `AUTH_INVALID` /
 * `AUTH_PERMISSION_DENIED` are permanent until the user acts, and retrying them
 * three times turns "your key was revoked" into a 21-second silence followed by the
 * same message. `RATE_LIMITED` and `NETWORK_ERROR` are the two §8 itself says are
 * worth backing off, and an `UNKNOWN_ERROR` from a 5xx is the third.
 */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof AppErrorException)) return false
  return (
    error.code === 'RATE_LIMITED' ||
    error.code === 'NETWORK_ERROR' ||
    error.code === 'UNKNOWN_ERROR'
  )
}

/**
 * The `{ code, message }` shape both the runner and the service report.
 *
 * Exported so `service.ts` reuses it: two copies drifted apart the moment one of them
 * gained a case, and the mismatch showed up as a status report whose code disagreed with
 * the round that produced it.
 */
export function toErrorSummary(error: unknown): { code: string; message: string } {
  if (error instanceof AppErrorException) return { code: error.code, message: error.message }
  return {
    code: 'UNKNOWN_ERROR',
    message: error instanceof Error ? error.message : String(error),
  }
}

export function createSyncRunner(options: SyncRunnerOptions): SyncRunner {
  const { provider, repository, syncState, logger } = options
  const pageSize = options.pageSize ?? 50
  const retry = options.retry ?? sleepRetry

  /**
   * Requests one page, retrying the failures that can pass.
   *
   * The final attempt's error is rethrown unchanged, so the caller sees
   * `RATE_LIMITED` rather than a generic wrapper: §8's "显示重试倒计时" needs the
   * specific code, not "something went wrong".
   */
  async function listWithRetry(after: string | null) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await provider.listInbound({
          limit: pageSize,
          // `null` and `''` both mean "first page"; the adapter drops the parameter.
          ...(after === null ? {} : { after }),
        })
      } catch (error) {
        const delay = PAGE_RETRY_DELAYS_MS[attempt]
        if (delay === undefined || !isRetryable(error)) throw error
        logger?.warn({
          operation: 'sync.list.retry',
          message: `Page request failed, retrying in ${String(delay)}ms`,
          details: toErrorSummary(error),
        })
        await retry({ attempt: attempt + 1, delayMs: delay, error })
      }
    }
  }

  return {
    async run(runOptions) {
      const full = runOptions?.full === true
      // `record_attempt` is deliberately **not** stamped here. `sync_state` is the
      // service's bookkeeping ("did a round start, and how did it end"), and the service
      // is the only thing that knows a round was requested — a runner can also be called
      // directly, e.g. by the launch compensation, and two writers of one field is how
      // `last_attempt_at` starts reporting a time no round started at.

      let scanned = 0
      let inserted = 0
      let failed = 0
      let after: string | null = null
      /** The first id of the first page — the newest — for the cursor hint. */
      let newestSeenId: string | null = null
      let oldestNewIdThisRound: string | null = null
      let plan: WatermarkScanState = { knownStreak: 0, knownIds: repository.knownIds(), full }

      try {
        for (;;) {
          const page = await listWithRetry(after)
          const decision = planAfterPage(
            plan,
            page.items.map((item) => ({ id: item.resendEmailId })),
            page.hasMore,
          )
          plan = decision.state

          // Only the items the planner reported as new are fetched in detail. That
          // is what makes a repeated sync cheap: the known ids are skipped without a
          // second call each.
          const newIdSet = new Set(decision.newIds)
          for (const item of page.items) {
            scanned += 1
            if (item.resendEmailId === page.items[0]?.resendEmailId && newestSeenId === null) {
              newestSeenId = item.resendEmailId
            }
            if (!newIdSet.has(item.resendEmailId)) continue

            try {
              const detail = await provider.getInbound(item.resendEmailId)
              const saved = repository.saveInbound(detail)
              if (saved.inserted) inserted += 1
            } catch (error) {
              // Rule 1: isolate the mail, keep the round. Recording the summary is
              // what makes the row visible as "内容未同步" with a retry (§8).
              failed += 1
              logger?.warn({
                operation: 'sync.get.failed',
                message: `Could not fetch ${item.resendEmailId}`,
                details: toErrorSummary(error),
              })
              try {
                repository.saveFailedInbound(item)
              } catch (writeError) {
                // Even the placeholder write can fail (disk full, lock). That is
                // no longer a per-mail problem: the archive is not accepting
                // writes, so the round has to report failure rather than silently
                // dropping the mail.
                throw writeError
              }
            }
          }

          if (decision.stop) {
            if (decision.newIds.length > 0) oldestNewIdThisRound = oldestNewId(decision.newIds)
            break
          }
          after = decision.nextCursor
          if (after === null) break
        }

        // The runner **reports** the outcome and does not record it: `sync_state` has one
        // owner (the service), because a round can be driven from the scheduler, the IPC
        // channel or a test's stub runner, and every writer of one field is a chance for
        // the row to disagree with what actually happened.
        //
        // `lastSeenId` prefers the oldest *new* id (the deepest the watermark moved); an
        // all-known round keeps the newest id it saw, which is the best available hint.
        return {
          inserted,
          scanned,
          failed,
          state: 'ok',
          error: null,
          lastSeenId: oldestNewIdThisRound ?? newestSeenId,
        }
      } catch (error) {
        const summary = toErrorSummary(error)
        logger?.warn({ operation: 'sync.run.failed', message: summary.message })
        // Per-mail failures are already recorded on their rows; what a caller can
        // act on is the round-level cause, so that is what is returned.
        return { inserted, scanned, failed, state: 'failed', error: summary }
      }
    },
  }
}
