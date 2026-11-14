import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { createSettingsStore } from '../../src/main/settings'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'

/**
 * A-14: `settings.get` / `settings.set` over the `settings` table, with the five
 * fields' defaults and the range clamp from `docs/v1-scope.md` §5.
 *
 * The acceptance facts this file pins:
 *  - no row yet → defaults, not nulls;
 *  - an out-of-range value is clamped and *that clamped value* is what lands on
 *    disk (`pollVisibleSeconds=1 → 10`, `pollBackgroundSeconds=-1 → 0`);
 *  - `patch` only touches the fields it carries;
 *  - a wrong type is refused with `INVALID_ARGUMENT` and writes nothing;
 *  - a second store over the same file sees the change (i.e. "重启后仍生效").
 */
afterEach(cleanupDatabases)

function store(database: MailDatabase = freshDatabase('mail-settings-')) {
  return createSettingsStore({ database })
}

function rawRows(database: MailDatabase): Record<string, string> {
  const rows = database.prepare('SELECT key, value FROM settings ORDER BY key').all() as {
    key: string
    value: string
  }[]
  return Object.fromEntries(rows.map((row) => [row.key, row.value]))
}

describe('settings · defaults', () => {
  it('answers the documented defaults before anything has been written', () => {
    const settings = store()

    expect(settings.get()).toEqual({
      // 10, not the design doc's 60: §9 requires arrival within 30s and a poll interval
      // bounds it. See the DEFAULT_SETTINGS comment and `measure-latency.mjs`.
      pollVisibleSeconds: 10,
      pollBackgroundSeconds: 300,
      syncOnLaunch: true,
      dailyFullScan: true,
      closeToTray: false,
    })
  })

  it('does not create rows just because it was read', () => {
    // Reads happen on every scheduler tick; writing on read would turn a poll
    // loop into a write loop.
    const database = freshDatabase('mail-settings-')
    store(database).get()

    expect(rawRows(database)).toEqual({})
  })
})

describe('settings · clamping', () => {
  it('clamps pollVisibleSeconds to the 10–600 range', () => {
    const settings = store()

    expect(settings.set({ pollVisibleSeconds: 1 }).pollVisibleSeconds).toBe(10)
    expect(settings.set({ pollVisibleSeconds: 99_999 }).pollVisibleSeconds).toBe(600)
    // In-range values are untouched, including the boundaries.
    expect(settings.set({ pollVisibleSeconds: 600 }).pollVisibleSeconds).toBe(600)
    expect(settings.set({ pollVisibleSeconds: 10 }).pollVisibleSeconds).toBe(10)
  })

  it('clamps pollBackgroundSeconds to 0–1800, keeping 0 meaningful', () => {
    const settings = store()

    // 0 is not "unset": it means "do not poll while the window is unfocused".
    expect(settings.set({ pollBackgroundSeconds: -1 }).pollBackgroundSeconds).toBe(0)
    expect(settings.set({ pollBackgroundSeconds: 0 }).pollBackgroundSeconds).toBe(0)
    expect(settings.set({ pollBackgroundSeconds: 7_200 }).pollBackgroundSeconds).toBe(1_800)
  })
})

describe('settings · patch semantics', () => {
  it('only changes the fields the patch carries', () => {
    const settings = store()
    settings.set({ pollVisibleSeconds: 120, closeToTray: true })

    const patched = settings.set({ dailyFullScan: false })

    expect(patched).toEqual({
      pollVisibleSeconds: 120,
      pollBackgroundSeconds: 300,
      syncOnLaunch: true,
      dailyFullScan: false,
      closeToTray: true,
    })
  })

  it('returns the whole settings object so a caller never has to merge', () => {
    const settings = store()
    expect(settings.set({ syncOnLaunch: false })).toMatchObject({
      syncOnLaunch: false,
      pollVisibleSeconds: DEFAULT_SETTINGS.pollVisibleSeconds,
    })
  })
})

describe('settings · refusals', () => {
  it('rejects a wrong field type with INVALID_ARGUMENT and writes nothing', () => {
    const database = freshDatabase('mail-settings-')
    const settings = store(database)

    // The router's Zod gate already refuses this payload; the store refuses it
    // too, because a value that reaches the table unvalidated is a corrupt
    // setting that every later reader would trust.
    let code = null
    try {
      settings.set({ pollVisibleSeconds: '60' } as unknown as { pollVisibleSeconds: number })
    } catch (error) {
      code = error instanceof AppErrorException ? error.code : 'not-an-AppErrorException'
    }

    expect(code).toBe('INVALID_ARGUMENT')
    expect(rawRows(database)).toEqual({})
    expect(settings.get()).toEqual(DEFAULT_SETTINGS)
  })

  it('rejects an unknown field instead of silently dropping it', () => {
    // A silently ignored field looks like a successful save; the caller then
    // shows "saved" for a setting that does not exist.
    const settings = store()

    expect(() => settings.set({ pollVisableSeconds: 120 } as unknown as object)).toThrow(
      AppErrorException,
    )
  })
})

describe('settings · persistence', () => {
  it('is still in force for a store opened later on the same file', () => {
    const database = freshDatabase('mail-settings-')
    store(database).set({ pollVisibleSeconds: 45, pollBackgroundSeconds: 0 })

    // "重启后仍生效": a new store, same file, no shared memory.
    expect(store(database).get()).toMatchObject({
      pollVisibleSeconds: 45,
      pollBackgroundSeconds: 0,
    })
  })

  it('stores the clamped value, not the value that was asked for', () => {
    const database = freshDatabase('mail-settings-')
    store(database).set({ pollVisibleSeconds: 1 })

    expect(JSON.parse(rawRows(database)['pollVisibleSeconds'] ?? 'null')).toBe(10)
  })
})
