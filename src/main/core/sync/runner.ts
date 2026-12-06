import { AppErrorException } from '../../../shared/errors'
import type { MailRepository } from '../../db/mail.repo'
import type { SyncStateRepository } from '../../db/sync-state.repo'
import type { InboundDetail, InboundProvider } from '../../resend/provider'
import { inlineCidImages, type InlineImageFetch } from './inline-images'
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
  /**
   * Downloads `cid:` images so the archived body is self-contained (B-05).
   *
   * Optional on purpose: without it the mail still archives with its `cid:`
   * references intact, which keeps B-02's contract independent of B-05. With it, each
   * inline image is fetched **after** the mail is archived and the resolved body is
   * written back (`docs/v1-scope.md` §6.2 rule 3).
   *
   * Injected rather than built here because resolving a signed URL is the provider's
   * job (`getInboundAttachment`), and this module deliberately knows nothing about
   * `download_url` (V-001 §4).
   */
  inlineImages?: InlineImageFetch | undefined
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

export interface SyncedMailSummary {
  /** Local database row id (`received_emails.id`) so clicking opens MailDetail directly. */
  id: string
  from: string
  subject: string
}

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
  /** Newly inserted mails from this round (sender + subject only, never body). */
  newMails?: SyncedMailSummary[]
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
  const inlineImages = options.inlineImages

  /**
   * Resolves a mail's `cid:` images and stores the inlined body (B-05).
   *
   * Called **after** the mail is archived, because `docs/v1-scope.md` §6.2 rule 3 says
   * the image download happens after the ingest transaction. The order is load-bearing:
   * a slow or hung image must not delay the row, and a mail is already readable — the
   * `cid:` references render as placeholders (B-10) — while its images resolve.
   *
   * Every failure mode is swallowed deliberately. The mail is already archived; an
   * image that cannot be fetched is recorded as a skip, and a bug in the inliner leaves
   * the original body alone. None of that is worth failing the row over.
   */
  async function resolveInlineImages(detail: InboundDetail): Promise<void> {
    if (inlineImages === undefined || detail.html === null) return

    try {
      const inlined = await inlineCidImages(
        {
          html: detail.html,
          attachments: detail.attachments,
          resendEmailId: detail.resendEmailId,
        },
        inlineImages,
      )
      for (const skip of inlined.skipped) {
        logger?.warn({
          operation: 'sync.inline.skipped',
          message: `Inline image ${skip.attachmentId} not inlined (${skip.reason})`,
          details: { resendEmailId: detail.resendEmailId, contentId: skip.contentId },
        })
      }
      repository.applyInlineImages({
        resendEmailId: detail.resendEmailId,
        html: inlined.html,
        attachments: detail.attachments,
        // Passed through as-is: `InlineSkip` is the archive's own shape, so there is no
        // second type to translate into (and therefore nothing to drift).
        skipped: inlined.skipped,
      })
    } catch (error) {
      // `inlineCidImages` is documented not to throw for per-image problems, so
      // reaching this is a bug in it — or a write failure on the update. Either way the
      // mail survives with its original body, which is the right trade.
      logger?.warn({
        operation: 'sync.inline.failed',
        message: 'Inline image pass failed; keeping the original body',
        details: toErrorSummary(error),
      })
    }
  }

  /**
   * Fetches one mail's detail.
   *
   * **`html_format: 'cid'` is always requested.** The API's default is `data_uri`
   * (V-001 §4), under which every inline image is base64 already: B-05 would have
   * nothing to inline, and a single large image would balloon the body with no ceiling
   * ever applied to it. Asking for `cid` is what makes the 5 MB rule enforceable.
   */
  async function fetchDetail(resendEmailId: string): Promise<InboundDetail> {
    return provider.getInbound(resendEmailId, { htmlFormat: 'cid' })
  }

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
      const newMails: SyncedMailSummary[] = []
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
              const detail = await fetchDetail(item.resendEmailId)
              // The user may have deleted a failed row while its retry was fetching.
              if (repository.isPermanentlyDeleted(item.resendEmailId)) continue
              const saved = repository.saveInbound(detail)
              if (saved.inserted) {
                inserted += 1
                newMails.push({
                  id: saved.id,
                  from: detail.from,
                  subject: detail.subject.trim() || '(无主题)',
                })
              }
              // B-05 runs after the archive write (§6.2 rule 3). It never throws, so a
              // broken image cannot turn this mail into a failed row.
              await resolveInlineImages(detail)
            } catch (error) {
              // Rule 1: isolate the mail, keep the round. Recording the summary is
              // what makes the row visible as "内容未同步" with a retry (§8).
              if (repository.isPermanentlyDeleted(item.resendEmailId)) continue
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
          ...(newMails.length > 0 ? { newMails } : {}),
        }
      } catch (error) {
        const summary = toErrorSummary(error)
        logger?.warn({ operation: 'sync.run.failed', message: summary.message })
        // Per-mail failures are already recorded on their rows; what a caller can
        // act on is the round-level cause, so that is what is returned.
        return {
          inserted,
          scanned,
          failed,
          state: 'failed',
          error: summary,
          ...(newMails.length > 0 ? { newMails } : {}),
        }
      }
    },
  }
}
