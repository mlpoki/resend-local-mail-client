import { AppErrorException } from '../../../shared/errors'
import type { AppSettings } from '../../../shared/schemas/settings'
import type { SyncStatusReport, SyncViewState } from '../../../shared/schemas/sync'
import type { MailRepository } from '../../db/mail.repo'
import type { SyncStateRepository } from '../../db/sync-state.repo'
import type { InboundProvider } from '../../resend/provider'
import {
  createSyncRunner,
  toErrorSummary,
  type SyncLogger,
  type SyncRunOutcome,
  type SyncRunner,
  type SyncedMailSummary,
} from './runner'
import type { InlineImageFetch } from './inline-images'
import { createSyncScheduler, type SchedulerClock } from './scheduler'
import type { SyncScheduler, SettingsSource } from './scheduler'

/**
 * The `sync.run` / `sync.status` service (B-13).
 *
 * One module owns "a sync happened", so the IPC button and the scheduler cannot
 * disagree about what running a sync does or about what it recorded. It also owns
 * the two facts the UI must not conflate (`Resend Local Mail Client 技术设计案.md` §4.3):
 *
 *  - **`receiving`** — from `capabilities.receiving` via the domain store (A-09),
 *    `null` when unknown. "收件通道未开启" and "已同步但暂无来信" are different
 *    answers, and the only way to keep them different is to report the input rather
 *    than to infer it.
 *  - **`mailCount`** — so "no mail yet" is a counted fact.
 *
 * Two decisions worth naming:
 *
 *  1. **The provider is resolved per run.** The API key can be replaced or cleared
 *     while the app runs; caching a provider would keep using the launch-time key.
 *  2. **A second concurrent run is refused, not queued.** Two rounds interleave
 *     `sync_state` writes and fetch the same detail twice; the honest answer to the
 *     caller is "already running".
 */

export interface SyncServiceOptions {
  /** A ready runner, or the pieces to build one per call. */
  runner?: SyncRunner
  /** Resolved per run, so a replaced key is honoured. */
  provider?: () => Promise<InboundProvider>
  repository?: MailRepository
  /** Where a run's outcome is recorded. Required. */
  syncState: SyncStateRepository
  settings: SettingsSource
  /** Timers for the scheduler. Injected by tests. */
  clock?: SchedulerClock
  /** Wall clock, injected by tests. */
  now?: () => Date
  /** How many rows the archive holds, for the "synced but empty" report. */
  mailCount?: () => number
  /**
   * Whether any domain can receive, or `null` when that is not known.
   *
   * A function rather than a value because the domain list changes while the app
   * runs, and a cached `false` would keep the inbox on "去配置域名" after the user
   * fixed it.
   */
  receiving?: () => Promise<boolean | null>
  /**
   * Downloads `cid:` images so archived bodies are self-contained (B-05).
   *
   * Passed through to the runner this service builds. Absent means "do not inline": the
   * mail still archives, it just keeps its `cid:` references, which is the behaviour
   * every existing test of this service relies on.
   *
   * Ignored when a ready-made `runner` is supplied, for the same reason `provider` is:
   * that runner is already fully configured, and silently re-wiring one of its options
   * from here would make two owners for its behaviour.
   */
  inlineImages?: InlineImageFetch | undefined
  /** Called after a successful round inserts one or more new mails. */
  onNewMails?: ((mails: SyncedMailSummary[]) => void | Promise<unknown>) | undefined
  logger?: SyncLogger | undefined
}

export interface RunOutcome extends SyncRunOutcome {
  /** True when the call was refused because a round was already running. */
  busy?: boolean
}

export interface SyncService {
  run(options?: { full?: boolean }): Promise<RunOutcome>
  status(): Promise<SyncStatusReport>
  /** The scheduler this service runs; create once and start it, or not at all. */
  createScheduler(): SyncScheduler
}

export function createSyncService(options: SyncServiceOptions): SyncService {
  const { syncState, settings } = options
  const now = options.now ?? (() => new Date())
  const logger = options.logger

  let inFlight: Promise<RunOutcome> | null = null
  /**
   * The last round's failure *code*, held in memory only.
   *
   * `sync_state` has no column for it (§4 fixes that table), and the alternative —
   * inferring the code from the message text — invents a fact from prose. After a
   * restart the code is therefore `null` and the UI falls back to the message, which
   * is what it would have shown anyway without a code.
   */
  let lastFailureCode: string | null = null
  /** When the last round started, for "syncing" detection and the countdown. */
  let runningSince: Date | null = null
  /** When the next automatic attempt is due, filled in by the scheduler hook. */
  let nextPollAt: Date | null = null

  function buildRunner(provider: InboundProvider): SyncRunner {
    if (options.runner !== undefined) return options.runner
    if (options.repository === undefined) {
      // A construction bug, not a user condition: the caller must supply either a
      // runner or the pieces to build one.
      throw new Error('createSyncService needs either a runner or a repository')
    }
    return createSyncRunner({
      provider,
      repository: options.repository,
      syncState,
      pageSize: 50,
      ...(options.inlineImages === undefined ? {} : { inlineImages: options.inlineImages }),
      ...(logger === undefined ? {} : { logger }),
    })
  }

  async function providerOf(): Promise<InboundProvider> {
    if (options.provider === undefined) {
      throw new AppErrorException('NOT_IMPLEMENTED', '没有可用的 Resend 客户端')
    }
    return options.provider()
  }

  /**
   * Resolves the runner for one round.
   *
   * A supplied runner wins and needs no provider: it is already bound to one. Only
   * the "build it from pieces" path resolves a provider, and only there can a missing
   * key be the reason a round cannot start.
   */
  async function runnerFor(): Promise<SyncRunner> {
    if (options.runner !== undefined) return options.runner
    return buildRunner(await providerOf())
  }

  async function doRun(requested: { full?: boolean }): Promise<RunOutcome> {
    runningSince = now()
    lastFailureCode = null

    // The service owns `sync_state`, so it stamps the attempt for *every* path — the one
    // that cannot resolve a provider and the one that runs. Stamping it in the runner as
    // well made "last attempt" a field with two owners.
    syncState.recordAttempt()

    let runner: SyncRunner
    try {
      runner = await runnerFor()
    } catch (error) {
      // Resolving the provider can fail for a user-fixable reason (no key). That is a
      // recorded failure, not an exception the renderer has to interpret.
      const summary = toErrorSummary(error)
      syncState.recordFailure({ message: summary.message })
      lastFailureCode = summary.code
      runningSince = null
      return { inserted: 0, scanned: 0, failed: 0, state: 'failed', error: summary }
    }

    try {
      const outcome = await runner.run({ full: requested.full === true })

      // The service owns `sync_state`, so it is the one that records the outcome. A
      // `busy` outcome is not a round at all and must not overwrite the row.
      if (outcome.state === 'ok') {
        syncState.recordSuccess({ lastSeenId: outcome.lastSeenId ?? null })
        if (
          outcome.newMails !== undefined &&
          outcome.newMails.length > 0 &&
          options.onNewMails !== undefined
        ) {
          try {
            const maybePromise = options.onNewMails(outcome.newMails)
            if (maybePromise !== undefined) {
              void maybePromise.catch((error: unknown) => {
                logger?.warn({
                  operation: 'sync.notify.failed',
                  message: error instanceof Error ? error.message : String(error),
                })
              })
            }
          } catch (error) {
            logger?.warn({
              operation: 'sync.notify.failed',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }
      } else if (outcome.state === 'failed') {
        lastFailureCode = outcome.error?.code ?? 'UNKNOWN_ERROR'
        syncState.recordFailure({ message: outcome.error?.message ?? '同步失败' })
      }
      return outcome
    } finally {
      runningSince = null
    }
  }

  return {
    run(requested) {
      // Refuse rather than queue: the caller (a click or a timer tick) has nothing
      // useful to do with a queued duplicate.
      if (inFlight !== null) {
        // `busy`, never `ok`: a refusal is not a success. Reporting it as one made the
        // loser of the startup race (index.ts's launch pass vs the scheduler's first
        // tick) look like a completed round that simply found nothing.
        return Promise.resolve({
          inserted: 0,
          scanned: 0,
          failed: 0,
          state: 'busy' as const,
          error: null,
          busy: true,
        })
      }
      const promise = doRun(requested ?? {}).finally(() => {
        inFlight = null
      })
      inFlight = promise
      return promise
    },

    async status() {
      const record = syncState.read()
      const receiving = options.receiving === undefined ? null : await options.receiving()

      // Four states, in the order that matters to the user: a running round first
      // (something is happening now), then "never tried", then the last outcome.
      //
      // `record.status === 'syncing'` also counts as running: it means this process has
      // a round in flight (`runningSince`) *or* the previous process died mid-round.
      // "正在同步" is the honest reading either way; reporting it as a failure with no
      // reason was a claim the app could not support (caught by auditing a real archive
      // after a hard kill).
      let state: SyncViewState
      if (runningSince !== null || record.status === 'syncing') state = 'syncing'
      else if (record.lastAttemptAt === null) state = 'idle'
      else if (record.status === 'failed') state = 'failed'
      else state = 'ok'

      const nextPollSeconds = intervalSeconds(settings.get())
      return {
        state,
        lastSuccessAt: record.lastSuccessAt,
        lastAttemptAt: record.lastAttemptAt,
        error:
          record.status === 'failed' && record.errorMessage !== null
            ? {
                // `null` after a restart: §4's table has no code column, and guessing
                // one from the message text would be inventing a fact. The renderer
                // falls back to the message, which it has.
                code: lastFailureCode ?? '',
                message: record.errorMessage,
              }
            : null,
        receiving,
        mailCount: options.mailCount === undefined ? 0 : options.mailCount(),
        nextPollSeconds,
        // The countdown is only meaningful when something is going to happen; a
        // healthy sync shows nothing rather than a ticking clock.
        retryInSeconds:
          state === 'failed' && nextPollAt !== null
            ? Math.max(0, Math.ceil((nextPollAt.getTime() - now().getTime()) / 1_000))
            : null,
      }
    },

    createScheduler() {
      const scheduler = createSyncScheduler({
        settings,
        run: async ({ full }) => {
          const outcome = await this.run({ full })
          return outcome
        },
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        now,
        // The scheduler is the only thing that knows when it will fire next, so the
        // countdown comes from here rather than from a re-derivation of the interval.
        onArm: (dueAt) => {
          nextPollAt = dueAt === null ? null : new Date(dueAt)
        },
        ...(logger === undefined ? {} : { logger }),
      })

      return scheduler
    },
  }
}

/**
 * The interval in seconds that the scheduler will actually use.
 *
 * Reads the *visible* interval, because that is the one the countdown promises: the
 * machine is focused while the user is looking at the status bar. `0` means the
 * scheduler is not polling at all.
 */
function intervalSeconds(settings: AppSettings): number {
  return settings.pollVisibleSeconds > 0 ? settings.pollVisibleSeconds : 0
}

