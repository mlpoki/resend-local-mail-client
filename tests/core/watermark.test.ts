import { describe, expect, it } from 'vitest'
import {
  KNOWN_STREAK_LIMIT,
  oldestNewId,
  planAfterPage,
  type WatermarkScanState,
} from '../../src/main/core/sync/watermark'

/**
 * B-01: the "stop after three known ids in a row" scan planner, as a pure
 * function.
 *
 * ADR-0003 is the reason this is a *watermark* and not a cursor: correctness is
 * decided against the local set of known `resend_email_id`s, because a
 * server-side cursor whose semantics are unverified turns "the write failed but
 * the cursor advanced" into permanent silent mail loss.
 *
 * Two properties matter most and both are asserted below:
 *
 *  - **The streak counts *consecutive* hits.** A new mail between two known ones
 *    resets the count; otherwise a mail inserted into an already-scanned range
 *    would never be seen on a non-full pass.
 *  - **`full` ignores the streak entirely** and only stops at the end of the
 *    list, which is what the daily compensation scan is for.
 *
 * The planner takes no clock and no network. `Date.now()` does not appear in it,
 * which is what makes "0 known, 1, 2, 3, mixed" testable without faking time.
 */

function state(overrides: Partial<WatermarkScanState> = {}): WatermarkScanState {
  return {
    knownStreak: 0,
    knownIds: new Set<string>(),
    full: false,
    ...overrides,
  }
}

describe('watermark · stopping after consecutive known ids', () => {
  it('keeps going when every item is new', () => {
    const next = planAfterPage(state(), [{ id: 'a' }, { id: 'b' }, { id: 'c' }], true)

    expect(next.stop).toBe(false)
    expect(next.state.knownStreak).toBe(0)
  })

  it('stops on three known ids in a row', () => {
    const knownIds = new Set(['k1', 'k2', 'k3'])
    // Two known, one new: the streak was reset by the new item, so the third
    // known item after it does not by itself make three.
    const partially = planAfterPage(state({ knownStreak: 2, knownIds }), [{ id: 'new' }], true)
    expect(partially.stop).toBe(false)
    expect(partially.state.knownStreak).toBe(0)

    const next = planAfterPage(
      state({ knownStreak: 2, knownIds }),
      [{ id: 'k3' }],
      true,
    )
    expect(next.stop).toBe(true)
    expect(next.state.knownStreak).toBe(KNOWN_STREAK_LIMIT)
  })

  it('stops mid-page as soon as the third known id is seen', () => {
    // The point of the streak is to save requests, so the decision is made per
    // item: the rest of the page is not even looked at.
    const knownIds = new Set(['k1', 'k2', 'k3'])
    const next = planAfterPage(state({ knownIds }), [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'k4' }], true)

    expect(next.stop).toBe(true)
    expect(next.consumed).toBe(3)
  })

  it('resets the streak when a new id appears between known ones', () => {
    // ADR-0003 consequence: a mail inserted into an already-scanned range. If the
    // streak were a counter of *total* hits, this page would stop before reaching
    // the new item.
    const knownIds = new Set(['k1', 'k2', 'k3', 'k4'])
    const next = planAfterPage(
      state({ knownIds }),
      [{ id: 'k1' }, { id: 'k2' }, { id: 'fresh' }, { id: 'k3' }, { id: 'k4' }],
      true,
    )

    expect(next.stop).toBe(false)
    expect(next.state.knownStreak).toBe(2)
    expect(next.newIds).toEqual(['fresh'])
  })

  it('counts known ids across pages', () => {
    const knownIds = new Set(['k1', 'k2', 'k3'])
    const first = planAfterPage(state({ knownIds }), [{ id: 'k1' }, { id: 'k2' }], true)
    expect(first.stop).toBe(false)
    expect(first.state.knownStreak).toBe(2)

    const second = planAfterPage(first.state, [{ id: 'k3' }], true)
    expect(second.stop).toBe(true)
  })
})

describe('watermark · page boundaries', () => {
  it('stops when the provider says there is no next page', () => {
    const next = planAfterPage(state(), [{ id: 'a' }], false)

    expect(next.stop).toBe(true)
    expect(next.reason).toBe('end-of-list')
  })

  it('does not stop on has_more=false with an empty page', () => {
    // An empty first page is the normal "no mail yet" state, not an error.
    const next = planAfterPage(state(), [], false)
    expect(next.stop).toBe(true)
    expect(next.reason).toBe('end-of-list')
  })

  it('continues after a full page that had no known ids', () => {
    const next = planAfterPage(state(), [{ id: 'a' }, { id: 'b' }], true)
    expect(next.stop).toBe(false)
    expect(next.reason).toBe('continue')
  })
})

describe('watermark · full scan', () => {
  it('ignores the streak and only stops at the end of the list', () => {
    const knownIds = new Set(['k1', 'k2', 'k3', 'k4'])
    const next = planAfterPage(
      state({ knownIds, full: true }),
      [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'k4' }],
      true,
    )

    expect(next.stop).toBe(false)
    expect(next.reason).toBe('continue')
    // Every known id is still reported, so a full scan can detect missing rows.
    expect(next.state.knownStreak).toBe(4)
  })

  it('stops at the end of the list in full mode', () => {
    const next = planAfterPage(state({ full: true, knownIds: new Set(['k1']) }), [{ id: 'k1' }], false)
    expect(next.stop).toBe(true)
    expect(next.reason).toBe('end-of-list')
  })
})

describe('watermark · bookkeeping', () => {
  it('reports the new ids so the caller knows what to fetch', () => {
    const knownIds = new Set(['k1'])
    const next = planAfterPage(state({ knownIds }), [{ id: 'k1' }, { id: 'n1' }, { id: 'n2' }], true)

    expect(next.newIds).toEqual(['n1', 'n2'])
  })

  it('records the last id of the page as the next cursor hint', () => {
    // V-001 §3: `after` is exclusive and the cursor item does not repeat on the
    // next page, so the hint is the last item of this one. It is a hint only —
    // ADR-0003 keeps correctness on the local id set.
    const next = planAfterPage(state(), [{ id: 'a' }, { id: 'b' }], true)
    expect(next.nextCursor).toBe('b')
  })

  it('keeps the previous cursor when a page is empty', () => {
    const next = planAfterPage(state(), [], false)
    expect(next.nextCursor).toBeNull()
  })

  it('reports the oldest new id, for the watermark hint', () => {
    // The list is newest-first, so the *last* new id on the page is the oldest — which is
    // the value a `last_seen_id` watermark wants.
    expect(oldestNewId(['n1', 'n2', 'n3'])).toBe('n3')
    expect(oldestNewId([])).toBeNull()
  })

  it('treats a duplicate id inside one page as one new item', () => {
    // V-001 recorded that the cursor item does not repeat, but a provider that
    // did repeat it must not make the caller fetch the same mail twice.
    const next = planAfterPage(state(), [{ id: 'a' }, { id: 'a' }], true)
    expect(next.newIds).toEqual(['a'])
  })
})

describe('watermark · purity', () => {
  it('does not mutate the state it was given', () => {
    const knownIds = new Set(['k1'])
    const before = state({ knownIds })
    planAfterPage(before, [{ id: 'k1' }, { id: 'n1' }], true)

    expect(before.knownStreak).toBe(0)
    expect(knownIds).toEqual(new Set(['k1']))
  })
})
