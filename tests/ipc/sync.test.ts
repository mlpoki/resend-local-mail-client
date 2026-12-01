import { describe, expect, it, vi } from 'vitest'
import { createSyncHandlers } from '../../src/main/ipc/sync'
import { createSettingsHandlers } from '../../src/main/ipc/settings'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import type { SyncService, RunOutcome } from '../../src/main/core/sync/service'
import type { SyncStatusReport } from '../../src/shared/schemas/sync'
import type { SettingsStore } from '../../src/main/settings'
import type { AppSettings } from '../../src/shared/schemas/settings'

/**
 * The thin IPC layer for `settings.*` and `sync.*`.
 *
 * Worth testing even though the handlers are one-liners, because two things about
 * them are contract:

 *  - `settings.set` answers the **post-write** object. A handler that echoed the
 *    patch would let the renderer display 1 second for a value the store clamped to
 *    10.
 *  - `sync.run` forwards `full` as a boolean and defaults it to `false`, so the
 *    daily compensation scan cannot be triggered by an omitted field.
 */
function settingsStore(overrides: Partial<AppSettings> = {}): SettingsStore {
  let current: AppSettings = { ...DEFAULT_SETTINGS, ...overrides }
  let soundPath: string | null = null
  const listeners = new Set<(next: AppSettings) => void>()
  return {
    get: () => current,
    set: (patch) => {
      // Mirrors the real store: merge, then answer the whole object.
      current = { ...current, ...patch }
      for (const listener of listeners) listener(current)
      return current
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSoundPath: () => soundPath,
    setSoundPath: (filePath) => {
      soundPath = filePath
    },
  }
}

function statusReport(overrides: Partial<SyncStatusReport> = {}): SyncStatusReport {
  return {
    state: 'ok',
    lastSuccessAt: '2026-11-07T12:00:00.000Z',
    lastAttemptAt: '2026-11-07T12:00:00.000Z',
    error: null,
    receiving: true,
    mailCount: 0,
    nextPollSeconds: 60,
    retryInSeconds: null,
    ...overrides,
  }
}

function syncService(options: { outcome?: RunOutcome; status?: SyncStatusReport } = {}) {
  const run = vi.fn(
    async (): Promise<RunOutcome> =>
      options.outcome ?? { inserted: 0, scanned: 0, failed: 0, state: 'ok', error: null },
  )
  const status = vi.fn(async () => options.status ?? statusReport())
  return { service: { run, status, createScheduler: vi.fn() } as unknown as SyncService, run, status }
}

describe('settings handlers', () => {
  it('answers the defaults on get', () => {
    const handlers = createSettingsHandlers({ store: settingsStore() })
    expect((handlers['settings.get'] as () => AppSettings)()).toEqual(DEFAULT_SETTINGS)
  })

  it('answers the clamped post-write object, not the requested patch', () => {
    // The renderer shows what it gets back; echoing the patch would display a value
    // the store never accepted.
    const store = settingsStore()
    const realSet = store.set
    store.set = (patch) => realSet(patch.pollVisibleSeconds === 1 ? { pollVisibleSeconds: 10 } : patch)
    const handlers = createSettingsHandlers({ store })

    const result = (handlers['settings.set'] as (input: unknown) => AppSettings)({
      patch: { pollVisibleSeconds: 1 },
    })

    expect(result.pollVisibleSeconds).toBe(10)
    expect(result).toMatchObject({
      pollBackgroundSeconds: DEFAULT_SETTINGS.pollBackgroundSeconds,
      syncOnLaunch: DEFAULT_SETTINGS.syncOnLaunch,
    })
  })
})

describe('sync handlers', () => {
  it('defaults full to false so a bare run is the cheap pass', () => {
    // The daily compensation scan must be a deliberate request; an omitted field
    // cannot mean "walk the whole account".
    const fake = syncService()
    const handlers = createSyncHandlers({ service: fake.service })

    void (handlers['sync.run'] as (input: unknown) => unknown)({})

    expect(fake.run).toHaveBeenCalledWith({ full: false })
  })

  it('forwards full when it is set', () => {
    const fake = syncService()
    const handlers = createSyncHandlers({ service: fake.service })

    void (handlers['sync.run'] as (input: unknown) => unknown)({ full: true })

    expect(fake.run).toHaveBeenCalledWith({ full: true })
  })

  it('reports the counts §5 lists', async () => {
    const fake = syncService({
      outcome: { inserted: 3, scanned: 5, failed: 1, state: 'ok', error: null },
    })
    const handlers = createSyncHandlers({ service: fake.service })

    const result = await (handlers['sync.run'] as (input: unknown) => Promise<unknown>)({
      full: false,
    })

    expect(result).toMatchObject({ inserted: 3, scanned: 5, failed: 1, state: 'ok' })
  })

  it('passes the status report straight through', async () => {
    const fake = syncService({ status: statusReport({ state: 'failed', receiving: false }) })
    const handlers = createSyncHandlers({ service: fake.service })

    const result = await (handlers['sync.status'] as () => Promise<SyncStatusReport>)()

    expect(result).toEqual(statusReport({ state: 'failed', receiving: false }))
  })
})
