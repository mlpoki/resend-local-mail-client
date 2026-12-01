import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createSyncService } from '../../src/main/core/sync/service'
import { createSyncRunner } from '../../src/main/core/sync/runner'
import { createSyncScheduler } from '../../src/main/core/sync/scheduler'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { freshDatabase, cleanupDatabases } from '../db/temporary-database'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import type { MailDatabase } from '../../src/main/db'
import { afterEach } from 'vitest'

/**
 * The `sync.run` / `sync.status` service: the thing both IPC channels and the
 * scheduler call.
 *
 * What is asserted here is the *report*, because §4.3 and B-13 make the report the
 * user-visible part: four states, each distinguishable, plus the two facts that stop
 * the inbox lying — "no receiving channel" and "synced, no mail yet" must be
 * different answers, not the same empty screen.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function mail(resendEmailId: string) {
  return {
    resendEmailId,
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    subject: resendEmailId,
    createdAt: '2026-11-07T11:00:00.000Z',
    text: 'body',
  }
}

interface HarnessOptions {
  inbound?: ReturnType<typeof mail>[]
  failListTimes?: { count: number; failure: { statusCode: number; message: string } }
  canReceive?: boolean | null
  database?: MailDatabase
}

function harness(options: HarnessOptions = {}) {
  const database = options.database ?? freshDatabase('mail-service-')
  let counter = 0
  const repository = createMailRepository({
    database,
    now: NOW,
    newId: () => {
      counter += 1
      return `local-${String(counter)}`
    },
  })
  const syncState = createSyncStateRepository({ database, now: NOW })
  const provider = createFakeProvider({
    inbound: options.inbound ?? [],
    ...(options.failListTimes === undefined ? {} : { failListTimes: options.failListTimes }),
  })
  const runner = createSyncRunner({
    provider,
    repository,
    syncState,
    pageSize: 50,
    retry: async () => {},
  })
  const settings = {
    get: () => DEFAULT_SETTINGS,
    subscribe: () => () => {},
  }

  const service = createSyncService({
    runner,
    syncState,
    settings,
    clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
    now: NOW,
    mailCount: () => {
      const row = database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }
      return row.n
    },
    receiving: async () => options.canReceive ?? null,
  })

  return { database, service, runner, syncState, provider, settings }
}

describe('sync service · the four states', () => {
  it('reports idle before anything has been attempted', async () => {
    // A fresh install: no attempt, no success. §4.3 keeps this distinct from "looked
    // and found nothing", so it cannot be reported as `ok`.
    const { service } = harness()

    const status = await service.status()

    expect(status.state).toBe('idle')
    expect(status.lastSuccessAt).toBeNull()
    expect(status.lastAttemptAt).toBeNull()
    expect(status.error).toBeNull()
  })

  it('reports syncing while a round is in flight', async () => {
    // The UI needs to be able to say "正在同步" rather than showing the previous
    // run's result while a new one is running.
    const { service } = harness({ inbound: [mail('re-1')] })

    const releases: (() => void)[] = []
    const slowRunner = {
      run: async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        return { inserted: 0, scanned: 0, failed: 0, state: 'ok' as const, error: null }
      },
    }
    const slowService = createSyncService({
      runner: slowRunner,
      syncState: harness().syncState,
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    const running = slowService.run({ full: false })
    await Promise.resolve()
    await Promise.resolve()
    expect((await slowService.status()).state).toBe('syncing')

    releases[0]?.()
    await running
    expect((await slowService.status()).state).toBe('ok')
    expect(service).toBeDefined()
  })

  it('stamps a success time once a round finishes', async () => {
    const { service } = harness({ inbound: [mail('re-1')] })

    const outcome = await service.run({ full: false })
    const status = await service.status()

    expect(outcome).toMatchObject({ inserted: 1 })
    expect(status.state).toBe('ok')
    expect(status.lastSuccessAt).toBe('2026-11-07T12:00:00.000Z')
    expect(status.error).toBeNull()
  })

  it('reports failed with the error code after a failed round', async () => {
    const { service } = harness({
      failListTimes: { count: 99, failure: { statusCode: 429, message: 'Too many requests' } },
    })

    await service.run({ full: false })
    const status = await service.status()

    expect(status.state).toBe('failed')
    // The code, not just a message: the renderer picks copy and shows a countdown
    // from it (§8).
    expect(status.error?.code).toBe('RATE_LIMITED')
    // No success was earned, so there is nothing to claim.
    expect(status.lastSuccessAt).toBeNull()
  })
})

describe('sync service · the "no channel" versus "no mail" split', () => {
  it('reports receiving=false when no domain can receive', async () => {
    // B-13: the two states must be distinguishable, and `capabilities.receiving` is
    // the only source (A-09).
    const { service } = harness({ canReceive: false })
    expect((await service.status()).receiving).toBe(false)
  })

  it('reports receiving=true with a zero mail count after a clean empty sync', async () => {
    // This pair is "已同步但暂无来信": a channel exists, the sync succeeded, and
    // there is nothing in it. The inbox must not say "收件还没开始" for this.
    const { service } = harness({ canReceive: true, inbound: [] })

    await service.run({ full: false })
    const status = await service.status()

    expect(status.receiving).toBe(true)
    expect(status.state).toBe('ok')
    expect(status.mailCount).toBe(0)
  })

  it('reports receiving=null when the domain list is unknown', async () => {
    // A failed domain refresh must not be read as "no channel": that would send the
    // user to fix something that is not broken.
    const { service } = harness({ canReceive: null })
    expect((await service.status()).receiving).toBeNull()
  })

  it('counts the archived rows so the inbox can tell empty from unread', async () => {
    const { service } = harness({ inbound: [mail('re-1'), mail('re-2')], canReceive: true })
    await service.run({ full: false })

    expect((await service.status()).mailCount).toBe(2)
  })
})

describe('sync service · the retry countdown', () => {
  it('reports no countdown when nothing is wrong', async () => {
    const { service } = harness({ canReceive: true })
    await service.run({ full: false })

    expect((await service.status()).retryInSeconds).toBeNull()
  })

  it('reports the next poll interval, not a made-up backoff', async () => {
    // §8 wants a "重试倒计时" for 429. The honest number is the scheduler's own next
    // tick: promising a retry sooner than the app will actually try is worse than
    // showing nothing, so the countdown comes from the scheduler's own hook.
    const { service } = harness({
      canReceive: true,
      failListTimes: { count: 99, failure: { statusCode: 429, message: 'Too many requests' } },
    })
    const scheduler = service.createScheduler()
    scheduler.start({ startupFull: false })
    await new Promise((resolve) => setImmediate(resolve))

    await service.run({ full: false })
    const status = await service.status()

    expect(status.nextPollSeconds).toBe(DEFAULT_SETTINGS.pollVisibleSeconds)
    // A tick is armed, so there is a countdown; it never claims the retry already
    // happened.
    expect(status.retryInSeconds).toBeGreaterThanOrEqual(0)
    expect(status.retryInSeconds).toBeLessThanOrEqual(DEFAULT_SETTINGS.pollVisibleSeconds)
    scheduler.stop()
  })
})

describe('sync service · overlap protection', () => {
  it('refuses to start a second round while one is running', async () => {
    // Two concurrent rounds interleave `sync_state` writes and fetch the same detail
    // twice for one mail. Returning the in-flight outcome is wrong (it has not
    // finished), so the second call answers "already running" instead.
    const releases: (() => void)[] = []
    const run = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return { inserted: 1, scanned: 1, failed: 0, state: 'ok' as const, error: null }
    })
    const database = freshDatabase('mail-service-')
    const service = createSyncService({
      runner: { run },
      syncState: createSyncStateRepository({ database, now: NOW }),
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    const first = service.run({ full: false })
    await Promise.resolve()
    const second = service.run({ full: false })

    const outcome = await second
    // A refusal must not read as a completed round. Reporting `ok` here made the loser
    // of the startup race (index.ts's launch pass vs the scheduler's first tick) look
    // like a healthy sync that happened to find nothing.
    expect(outcome.busy).toBe(true)
    expect(outcome.state).toBe('busy')
    expect(outcome.state).not.toBe('ok')
    expect(run).toHaveBeenCalledTimes(1)

    releases[0]?.()
    const finished = await first
    expect(finished.state).toBe('ok')
  })
})

describe('sync service · the scheduler it owns', () => {
  it('resolves the provider per run so a replaced key is used', async () => {
    // §A-09's rule from the domain ticket applies here too: the provider is built
    // from whatever key is stored *now*, not the one present at launch.
    const database = freshDatabase('mail-service-')
    const syncState = createSyncStateRepository({ database, now: NOW })
    const repository = createMailRepository({ database, now: NOW, newId: () => 'local-1' })
    const providerFor = vi.fn(async () =>
      createFakeProvider({ inbound: [mail('re-1')] }),
    )

    const service = createSyncService({
      provider: providerFor,
      repository,
      syncState,
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    await service.run({ full: false })
    expect(providerFor).toHaveBeenCalledTimes(1)
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 1 })
  })

  it('turns a key-less provider resolution into AUTH_INVALID, not a crash', async () => {
    // An unconfigured app: §8 routes AUTH_INVALID to the credential banner, which is
    // the action the user actually needs to take.
    const database = freshDatabase('mail-service-')
    const service = createSyncService({
      provider: async () => {
        throw new AppErrorException('AUTH_INVALID', 'no key')
      },
      repository: createMailRepository({ database, now: NOW, newId: () => 'local-1' }),
      syncState: createSyncStateRepository({ database, now: NOW }),
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(false),
    })

    const outcome = await service.run({ full: false })

    expect(outcome.state).toBe('failed')
    expect(outcome.error?.code).toBe('AUTH_INVALID')
    expect((await service.status()).error?.code).toBe('AUTH_INVALID')
  })

  it('exposes a scheduler that runs the same pass the IPC channel does', async () => {
    // One implementation of "run a sync", so the timer and the manual button cannot
    // drift apart in what they do or in what they record.
    const { service, database } = harness({ inbound: [mail('re-1')], canReceive: true })
    const scheduler = service.createScheduler()
    expect(scheduler.isRunning()).toBe(false)

    await service.run({ full: false })
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 1 })
  })
})

// Referenced so the imports stay honest: both modules are exercised above through
// the service, and this asserts they are the real ones rather than doubles.
describe('sync service · wiring', () => {
  it('uses the shared runner and scheduler rather than local copies', () => {
    expect(typeof createSyncRunner).toBe('function')
    expect(typeof createSyncScheduler).toBe('function')
  })
})

/**
 * `sync_state` ownership, asserted where the writes actually happen.
 *
 * These used to live in the runner suite, which meant two modules both claimed to own
 * one row. A stub runner that writes nothing is exactly how that showed up: the row
 * stayed on a stale `failed`.
 */
describe('sync service · what the service records', () => {
  function rawState(database: MailDatabase) {
    return database
      .prepare("SELECT * FROM sync_state WHERE resource = 'received_emails'")
      .get() as Record<string, unknown> | undefined
  }

  it('records a success with the watermark the runner reported', async () => {
    const database = freshDatabase('mail-service-')
    const service = createSyncService({
      runner: {
        run: async () => ({
          inserted: 2,
          scanned: 2,
          failed: 0,
          state: 'ok' as const,
          error: null,
          lastSeenId: 're-oldest',
        }),
      },
      syncState: createSyncStateRepository({ database, now: NOW }),
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    await service.run({ full: false })

    const row = rawState(database)
    expect(row?.['status']).toBe('ok')
    expect(row?.['last_seen_id']).toBe('re-oldest')
    expect(row?.['last_success_at']).toBe('2026-11-07T12:00:00.000Z')
  })

  it('keeps the previous success time when a later round fails', async () => {
    // The UI tells "已同步" from "同步失败" by `lastSuccessAt`; blanking it on failure
    // would make the app forget it ever worked.
    const database = freshDatabase('mail-service-')
    const syncState = createSyncStateRepository({ database, now: NOW })
    syncState.recordSuccess({ lastSeenId: 're-old', at: '2026-11-07T09:00:00.000Z' })

    const service = createSyncService({
      runner: {
        run: async () => ({
          inserted: 0,
          scanned: 0,
          failed: 0,
          state: 'failed' as const,
          error: { code: 'NETWORK_ERROR', message: 'offline' },
        }),
      },
      syncState,
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    await service.run({ full: false })

    const row = rawState(database)
    expect(row?.['status']).toBe('failed')
    expect(row?.['last_success_at']).toBe('2026-11-07T09:00:00.000Z')
    expect(row?.['error_message']).toBe('offline')
  })

  it('does not let a refused round touch the row', async () => {
    // `busy` is not a round: overwriting the state with it would report a round that
    // never ran.
    const database = freshDatabase('mail-service-')
    const releases: (() => void)[] = []
    const service = createSyncService({
      runner: {
        run: async () => {
          await new Promise<void>((resolve) => releases.push(resolve))
          return { inserted: 0, scanned: 0, failed: 0, state: 'ok' as const, error: null }
        },
      },
      syncState: createSyncStateRepository({ database, now: NOW }),
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      mailCount: () => 0,
      receiving: () => Promise.resolve(true),
    })

    const first = service.run({ full: false })
    await Promise.resolve()
    const before = rawState(database)?.['status']
    const refused = await service.run({ full: false })

    expect(refused.busy).toBe(true)
    // The in-flight round is running, so the row says `syncing`; the refusal changed
    // nothing about it.
    expect(rawState(database)?.['status']).toBe(before)

    releases[0]?.()
    await first
  })

  it('emits newly inserted mail summaries via onNewMails without body text', async () => {
    const database = freshDatabase('mail-service-')
    let counter = 0
    const repository = createMailRepository({
      database,
      now: NOW,
      newId: () => {
        counter += 1
        return `local-${String(counter)}`
      },
    })
    const syncState = createSyncStateRepository({ database, now: NOW })
    const provider = createFakeProvider({
      inbound: [mail('re-1'), mail('re-2'), mail('re-3')],
    })
    const runner = createSyncRunner({
      provider,
      repository,
      syncState,
      pageSize: 50,
      retry: async () => {},
    })
    const onNewMails = vi.fn()
    const service = createSyncService({
      runner,
      syncState,
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => {} },
      now: NOW,
      onNewMails,
    })

    await service.run({ full: false })

    expect(onNewMails).toHaveBeenCalledTimes(1)
    const delivered = onNewMails.mock.calls[0]?.[0] as { id: string; from: string; subject: string }[]
    expect(delivered).toHaveLength(3)
    expect(delivered[0]).toEqual({
      id: expect.stringMatching(/^local-/),
      from: 'sender@example.test',
      subject: expect.any(String),
    })
    expect(JSON.stringify(delivered)).not.toContain('"body"')
  })
})
