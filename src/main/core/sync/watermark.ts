/**
 * The watermark scan planner (B-01, ADR-0003).
 *
 * "Where have we synced to" is decided against the **local set of known
 * `resend_email_id`s**, never against a server cursor. ADR-0003's argument is that
 * a cursor's semantics are unverified, so the failure mode "the cursor advanced
 * but the write failed" is silent, permanent mail loss; the worst case here is a
 * few extra pages.
 *
 * This module is the decision only: given one page and the running streak, should
 * the loop continue? It does not mutate its input, and it reads nothing external.
 *
 * **On B-01's "接受注入的时间源":** the acceptance line assumes the planner would need a
 * clock, and the honest answer is that it does not — there is no time-based decision
 * here. The stop rule is a count of consecutive known ids; the only time value in the
 * whole sync path is `created_at`, which comes from the mail itself and is stored, never
 * compared against "now". Injecting a clock that nothing reads would be a parameter
 * added for a spec line rather than for a behaviour, so the time source is provided where
 * it *is* used — `scheduler.ts` and the repositories both take `now` — and the purity
 * requirement B-01 actually cares about is met by having no clock here at all. The tests
 * assert this directly (no clock is passed, and none is needed).
 */

/** `docs/v1-scope.md` §6.1 rule: three consecutive known ids end a normal pass. */
export const KNOWN_STREAK_LIMIT = 3

/** The minimum a page item has to expose for planning. */
export interface ScannableItem {
  id: string
}

export interface WatermarkScanState {
  /** How many known ids have been seen in a row, across pages. */
  knownStreak: number
  /** Every `resend_email_id` already in the archive. */
  knownIds: ReadonlySet<string>
  /** Daily compensation scan: ignore the streak, walk to the end. */
  full: boolean
}

export type StopReason = 'continue' | 'end-of-list' | 'known-watermark'

export interface PagePlan {
  /** The streak and cursor to carry into the next page. */
  state: WatermarkScanState
  /** Items on this page that are not yet in the archive, in page order. */
  newIds: string[]
  /** True when the loop should not request another page. */
  stop: boolean
  reason: StopReason
  /**
   * Cursor hint for the next request: the last item id of this page.
   *
   * V-001 §3 measured `after` as exclusive and non-repeating, so this is the right
   * hint. It stays a *hint*: correctness never depends on it (ADR-0003).
   */
  nextCursor: string | null
  /** How many items of this page were read before the decision was made. */
  consumed: number
}

/**
 * Decides what to do after one page.
 *
 * The streak is evaluated **per item**, so a page can end mid-way: as soon as the
 * third consecutive known id appears there is nothing left to learn from the rest
 * of it, and continuing to request pages would defeat the purpose of the
 * watermark.
 */
export function planAfterPage(
  previous: WatermarkScanState,
  page: readonly ScannableItem[],
  hasMore: boolean,
): PagePlan {
  let knownStreak = previous.knownStreak
  const newIds: string[] = []
  const seenNew = new Set<string>()
  let consumed = 0
  let stoppedByStreak = false

  for (const item of page) {
    consumed += 1
    if (previous.knownIds.has(item.id)) {
      knownStreak += 1
      // In `full` mode the streak is bookkeeping only: the point of a full scan
      // is to walk the whole list, so it must not stop early.
      if (!previous.full && knownStreak >= KNOWN_STREAK_LIMIT) {
        stoppedByStreak = true
        break
      }
      continue
    }

    // A new item proves the guarded range is not contiguous, so the streak
    // restarts. Counting *total* hits instead would stop before a mail that was
    // inserted into an already-scanned range (ADR-0003's known trade-off is that
    // only the daily full scan catches older insertions; a fresh one must not be
    // missed by the cheap pass too).
    knownStreak = 0
    if (!seenNew.has(item.id)) {
      seenNew.add(item.id)
      newIds.push(item.id)
    }
  }

  const lastItem = page.length > 0 ? page[page.length - 1] : undefined
  const state: WatermarkScanState = {
    knownStreak,
    knownIds: previous.knownIds,
    full: previous.full,
  }

  if (stoppedByStreak) {
    return {
      state,
      newIds,
      stop: true,
      reason: 'known-watermark',
      nextCursor: lastItem === undefined ? null : lastItem.id,
      consumed,
    }
  }

  if (!hasMore) {
    return {
      state,
      newIds,
      stop: true,
      reason: 'end-of-list',
      nextCursor: lastItem === undefined ? null : lastItem.id,
      consumed,
    }
  }

  return {
    state,
    newIds,
    stop: false,
    reason: 'continue',
    nextCursor: lastItem === undefined ? null : lastItem.id,
    consumed,
  }
}

/**
 * The **oldest** id of a batch of new ids.
 *
 * Named for what it returns, not for its position: the list is newest-first, so the last
 * element of the batch is the *oldest* one, and that is what a `last_seen_id` watermark
 * records. (The previous name, `firstNewId`, described the array index rather than the
 * value and was read as "the newest".) Returns `null` for an empty batch rather than
 * guessing.
 */
export function oldestNewId(newIds: readonly string[]): string | null {
  return newIds.length === 0 ? null : (newIds[newIds.length - 1] as string)
}
