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
  /**
   * The previous round's outcome, as `sync_state.status` records it.
   *
   * `syncing` is a *dead* round here, not a live one: the single-instance lock means no
   * other process can own the archive, so a row still marked `syncing` at startup is the
   * corpse of the previous process.
   */
  status: 'ok' | 'failed' | 'syncing'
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
  // A round that ended in an error, or one that never ended at all, both leave the
  // watermark in an unknown position — so both need the full compensation scan.
  if (inputs.status === 'failed' || inputs.status === 'syncing') {
    return { full: true, reason: 'previous-failure' }
  }
  if (inputs.lastSuccessAt === null) return { full: true, reason: 'no-watermark' }
  return { full: false, reason: 'watermark' }
}

/**
 * The launch decision, and nothing else.
 *
 * There is deliberately **no** `runStartupSync` here any more. It existed, it was
 * bypassed (the app called it unconditionally, ignoring `syncOnLaunch`), and once the
 * scheduler owned the launch pass the only remaining caller was a test driving dead
 * code. What ships is: read `sync_state` → `planStartupSync` → hand the verdict to
 * `scheduler.start({ startupFull })`, which honours `syncOnLaunch` and runs exactly one
 * pass.
 *
 * `tests/core/startup.test.ts` drives that composition, not a function that no longer
 * runs in production.
 */
