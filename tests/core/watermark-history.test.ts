import { describe, expect, it } from 'vitest'
import { planAfterPage } from '../../src/main/core/sync/watermark'

/**
 * The user-facing question this file answers: **can existing history block a later mail
 * from being ingested?**
 *
 * Short answer: it can, in one narrow case, and that case is the documented trade-off in
 * ADR-0003 — not an accident.
 *
 * The list is newest-first, and the cheap pass stops after three consecutive known ids.
 * So a mail that appears *above* or *inside* the first three rows is always seen, while a
 * mail that Resend inserts *below* three already-known newer mails is not seen by the cheap
 * pass. The daily full scan (`full: true`) ignores the streak and does find it.
 *
 * These tests pin all three positions, because "history is inert" is the intuition and it
 * holds for the common case — but not for a late insertion.
 */
function known(...ids: string[]): Set<string> {
  return new Set(ids)
}

const fresh = { knownStreak: 0, full: false }

describe('watermark · history does not block a mail above the watermark', () => {
  it('sees a new mail that is newer than everything known', () => {
    // The overwhelmingly common case: a mail arrives now, so it is at the top.
    const decision = planAfterPage(
      { ...fresh, knownIds: known('k1', 'k2', 'k3', 'k4') },
      [{ id: 'brand-new' }, { id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'k4' }],
      true,
    )

    expect(decision.newIds).toEqual(['brand-new'])
    // It stops on the three known ids *behind* the new one — which is the point: the mail
    // was found on the first page, and there is nothing older worth walking to.
    expect(decision.stop).toBe(true)
    expect(decision.reason).toBe('known-watermark')
  })

  it('sees a new mail inserted between known ones on the first page', () => {
    // The streak resets on a new id, so an insertion this high is caught.
    const decision = planAfterPage(
      { ...fresh, knownIds: known('k1', 'k2', 'k3') },
      [{ id: 'k1' }, { id: 'brand-new' }, { id: 'k2' }],
      true,
    )

    expect(decision.newIds).toEqual(['brand-new'])
  })

  it('stops after three known ids and never looks further down', () => {
    // This is the cost saving, and also the documented blind spot.
    const decision = planAfterPage(
      { ...fresh, knownIds: known('k1', 'k2', 'k3') },
      [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'deeper' }],
      true,
    )

    expect(decision.stop).toBe(true)
    expect(decision.reason).toBe('known-watermark')
    expect(decision.newIds).toEqual([])
    // The 4th item was not even examined.
    expect(decision.consumed).toBe(3)
  })
})

describe('watermark · the one case history does block a later mail', () => {
  it('misses a mail inserted below three known newer ones', () => {
    // ADR-0003's accepted trade-off, stated as a test so it cannot be mistaken for a bug
    // report later: Resend inserting an *older-dated* mail into an already-scanned range
    // is invisible to the cheap pass.
    const decision = planAfterPage(
      { ...fresh, knownIds: known('k1', 'k2', 'k3') },
      [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'late-arrival' }],
      true,
    )

    expect(decision.newIds).not.toContain('late-arrival')
    expect(decision.stop).toBe(true)
  })

  it('finds it on the daily full scan, which ignores the streak', () => {
    // The compensation that makes the trade-off acceptable: one pass a day walks
    // everything and would report the missed id.
    const decision = planAfterPage(
      { knownStreak: 0, knownIds: known('k1', 'k2', 'k3'), full: true },
      [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }, { id: 'late-arrival' }],
      false,
    )

    expect(decision.newIds).toEqual(['late-arrival'])
    expect(decision.reason).toBe('end-of-list')
  })
})

describe('watermark · history keeps being scanned cheaply as it grows', () => {
  it('costs the same three items no matter how large the archive is', () => {
    // The reason the streak exists at all: without it, every poll would walk the whole
    // account. This is the "history becomes static and stops mattering" property the user
    // expects — it holds for the *scan*, and the per-round bookkeeping is measured
    // separately (`scripts/bench-watermark.ts`).
    const huge = new Set(Array.from({ length: 50_000 }, (_u, i) => `k${String(i)}`))
    const decision = planAfterPage(
      { ...fresh, knownIds: huge },
      [{ id: 'brand-new' }, { id: 'k0' }, { id: 'k1' }, { id: 'k2' }, { id: 'k3' }],
      true,
    )

    // The new mail is found, then it stops on the three known ones behind it.
    expect(decision.newIds).toEqual(['brand-new'])
    expect(decision.stop).toBe(true)
    expect(decision.consumed).toBe(4)
  })
})
