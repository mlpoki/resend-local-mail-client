import type { SyncStateRepository } from '../../db/sync-state.repo'
import type { SyncRunOutcome, SyncRunner } from './runner'

/**
 * Startup compensation (B-14).
 *
 * The app does not poll while it is closed (`Resend Local Mail Client 技术设计案.md` §4.3), so the first
 * thing a launch does is work out how much it does not know. Three cases, and the
 * *choice* between them is the whole of this module:
 *
 *  - **No success on record** → full scan. Either a first launch or a launch after
 *    every attempt failed; the local id set cannot be trusted as a watermark.
 *  - **Previous round failed** → full scan. A round that died part-way may have
 *    advanced the state before dying, so the gap it left is unknown. This is the
 *    compensation §4.3 asks for.
 *  - **Clean success on record** → the cheap incremental pass. It stops on three
 *    consecutive known ids, which is enough to catch anything since, at the cost of
 *    a page or two (ADR-0003).
 *
 * `syncOnLaunch` is deliberately **not** read here. It belongs to the scheduler
 * (B-13), and a flag honoured in two places is a flag that will eventually disagree
 * with itself.
 */

export type StartupReason = 'no-watermark' | 'previous-failure' | 'watermark'

export interface StartupPlan {
  /** Whether to ignore the watermark for this pass. */
  full: boolean
  reason: StartupReason
}

export interface StartupInputs {
  lastSuccessAt: string | null
  /** The previous round's outcome, as `sync_state.status` records it. */
  status: 'ok' | 'failed'
}

/**
 * Chooses between a full and an incremental pass.
 *
 * A stale-but-successful `lastSuccessAt` is *not* treated as "recent enough to
 * skip": the watermark decides what is missing, and it is compared against the
 * local id set rather than against the clock. That is why there is no time
 * threshold in this function at all.
 */
export function planStartupSync(inputs: StartupInputs): StartupPlan {
  if (inputs.status === 'failed') return { full: true, reason: 'previous-failure' }
  if (inputs.lastSuccessAt === null) return { full: true, reason: 'no-watermark' }
  return { full: false, reason: 'watermark' }
}

export interface RunStartupOptions {
  runner: SyncRunner
  syncState: SyncStateRepository
  logger?: { info(fields: { operation: string; message?: string }): void } | undefined
}

export interface StartupOutcome extends SyncRunOutcome {
  /** Whether this pass was a full scan, for the caller's logging and the UI. */
  full: boolean
  reason: StartupReason
}

/**
 * Plans and performs the launch pass.
 *
 * Returns a `failed` outcome rather than throwing for anything the *runner* reports, so
 * an app that cannot sync still opens — the archive it already has is readable, and the
 * status bar has a state for exactly this.
 *
 * It is **not** unconditionally non-throwing: `syncState.read()` and the runner's own
 * pre-flight `recordAttempt()` write happen before the runner's error handling, so a
 * database failure escapes. Callers must attach a `.catch` (the app's startup does);
 * claiming otherwise here would be a promise the code does not keep.
 */
export async function runStartupSync(options: RunStartupOptions): Promise<StartupOutcome> {
  const current = options.syncState.read()
  const plan = planStartupSync({ lastSuccessAt: current.lastSuccessAt, status: current.status })

  options.logger?.info({
    operation: 'sync.startup',
    message: plan.full ? `Full compensation scan (${plan.reason})` : 'Incremental sync',
  })

  const outcome = await options.runner.run({ full: plan.full })
  return { ...outcome, full: plan.full, reason: plan.reason }
}
