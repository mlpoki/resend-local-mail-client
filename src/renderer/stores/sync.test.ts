import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The sync store is the only thing that turns `sync.status` into what the bar shows.
 *
 * It sits under `src/` because `tests/` typechecks without DOM libs (`window`).
 *
 * The behaviour worth pinning was found by watching a real run, not by reading:
 * at the shipped 10-second interval a steady-state round takes 1–2 seconds, so the bar
 * flashed "正在同步…" every ten seconds forever. The app looked permanently busy while it
 * was idle between ticks.
 */
type Api = NonNullable<Window['api']>

function report(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ok: true as const,
    data: {
      state: 'ok',
      lastSuccessAt: '2026-11-14T12:00:00.000Z',
      lastAttemptAt: '2026-11-14T12:00:00.000Z',
      error: null,
      receiving: true,
      mailCount: 31,
      nextPollSeconds: 10,
      retryInSeconds: null,
      ...overrides,
    },
  }
}

function fakeApi(statusImpl: () => Promise<unknown>, runImpl?: () => Promise<unknown>) {
  const status = vi.fn(statusImpl)
  const run = vi.fn(runImpl ?? (async () => ({ ok: true as const, data: {} })))
  const api = { sync: { status, run } } as unknown as Api
  return { api, status, run }
}

async function loadStore(api: Api) {
  vi.resetModules()
  vi.stubGlobal('window', { api })
  const alerts = await import('./runtime-alert')
  const sync = await import('./sync')
  return { ...alerts, ...sync }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('sync store · brief runs stay quiet', () => {
  it('does not surface a syncing state that started moments ago', async () => {
    // The steady-state case: a 1–2s round at a 10s interval.
    const fake = fakeApi(async () => report({ state: 'syncing' }))
    const { useSync } = await loadStore(fake.api)
    const store = useSync()

    await store.refresh()

    // The last *completed* round is still the truth, so keep saying so.
    expect(store.report.value?.state).toBe('idle')
  })

  it('surfaces a run that has been going long enough to matter', async () => {
    vi.useFakeTimers()
    const fake = fakeApi(async () => report({ state: 'syncing' }))
    const { useSync } = await loadStore(fake.api)
    const store = useSync()

    await store.refresh() // starts the clock
    vi.advanceTimersByTime(4_000)
    await store.refresh()

    // Past the threshold: this is the first full scan, and saying so is useful.
    expect(store.report.value?.state).toBe('syncing')
  })

  it('keeps the previous outcome rather than dropping to idle', async () => {
    // A failed round followed by a brief tick must not read as "never synced".
    const responses = [report({ state: 'failed', error: { code: 'NETWORK_ERROR', message: 'x' } }), report({ state: 'syncing' })]
    let index = 0
    const fake = fakeApi(async () => responses[Math.min(index++, responses.length - 1)])
    const { useSync } = await loadStore(fake.api)
    const store = useSync()

    await store.refresh()
    expect(store.report.value?.state).toBe('failed')

    await store.refresh()
    expect(store.report.value?.state).toBe('failed')
  })

  it('recovers on the next completed report', async () => {
    const responses = [report({ state: 'syncing' }), report({ state: 'ok' })]
    let index = 0
    const fake = fakeApi(async () => responses[Math.min(index++, responses.length - 1)])
    const { useSync } = await loadStore(fake.api)
    const store = useSync()

    await store.refresh()
    await store.refresh()

    expect(store.report.value?.state).toBe('ok')
  })
})

describe('sync store · a user-initiated run is always visible', () => {
  it('shows progress immediately when the user clicks, however short the round', async () => {
    // Clicking "立即同步" must produce feedback; the suppression above is for the
    // background cadence, not for a deliberate action.
    // An array of resolvers, not a `let ... | null`: assigning from inside the promise
    // callback does not narrow for the TS checker, so `release?.()` reads as `never`.
    const releases: (() => void)[] = []
    const fake = fakeApi(
      async () => report({ state: 'ok' }),
      async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        return { ok: true as const, data: {} }
      },
    )
    const { useSync } = await loadStore(fake.api)
    const store = useSync()
    await store.refresh()

    const pending = store.run()
    await Promise.resolve()

    expect(store.busy.value).toBe(true)
    expect(store.report.value?.state).toBe('syncing')

    releases[0]?.()
    await pending
  })

  it('reports a failed run through the runtime banner when it is an auth problem', async () => {
    const fake = fakeApi(
      async () => report(),
      async () => ({ ok: false as const, error: { code: 'AUTH_INVALID' as const, message: 'no key' } }),
    )
    const { useSync, useRuntimeAlert } = await loadStore(fake.api)
    const store = useSync()
    await store.refresh()

    await store.run()

    expect(useRuntimeAlert().alert.value).toMatchObject({ code: 'AUTH_INVALID' })
  })
})

describe('sync store · resilience', () => {
  it('keeps the last report when a read fails', async () => {
    const fake = fakeApi(async () => report({ mailCount: 7 }))
    const { useSync } = await loadStore(fake.api)
    const store = useSync()
    await store.refresh()

    fake.status.mockResolvedValue({ ok: false as const, error: { code: 'DATABASE_ERROR' as const, message: 'locked' } })
    await store.refresh()

    // A transient read failure must not blank a working bar.
    expect(store.report.value?.mailCount).toBe(7)
    expect(store.callError.value).not.toBeNull()
  })

  it('does not start a second run while one is in flight', async () => {
    const releases: (() => void)[] = []
    const fake = fakeApi(
      async () => report(),
      async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        return { ok: true as const, data: {} }
      },
    )
    const { useSync } = await loadStore(fake.api)
    const store = useSync()

    const first = store.run()
    await Promise.resolve()
    await store.run()

    expect(fake.run).toHaveBeenCalledTimes(1)
    releases[0]?.()
    await first
  })
})
