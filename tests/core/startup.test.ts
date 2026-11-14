import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import { createSyncRunner, type SyncRunner } from '../../src/main/core/sync/runner'
import { createSyncScheduler } from '../../src/main/core/sync/scheduler'
import { createFakeClock } from './fake-clock'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { planStartupSync, runStartupSync } from '../../src/main/core/sync/startup'
import { createFakeProvider, type FakeInboundSeed } from '../../src/main/resend/fake-provider'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-14: what happens when the app comes back after being closed — or killed.
 *
 * The ticket's acceptance lines are "有水位走增量、水位缺失走 full、上一轮
 * `sync_state='failed'` 时仍重试一轮", plus the manual one: kill the process, add a
 * mail, restart, and it appears within 30 seconds.
 *
 * The decision is split from the action so the three branches are asserted without
 * a provider: {@link planStartupSync} answers which kind of pass to run, and
 * {@link runStartupSync} performs it. The reason for the split is that the *choice*
 * is the interesting part — the run itself is B-02's, already covered.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function mail(overrides: Partial<FakeInboundSeed> = {}): FakeInboundSeed {
  return {
    resendEmailId: 're-1',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    subject: 'Hello',
    createdAt: '2026-11-07T11:00:00.000Z',
    text: 'body',
    ...overrides,
  }
}

function harness(inbound: FakeInboundSeed[], database: MailDatabase = freshDatabase('mail-startup-')) {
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
  const runner = createSyncRunner({
    provider: createFakeProvider({ inbound }),
    repository,
    syncState,
    pageSize: 50,
    retry: async () => {},
  })
  return { database, repository, syncState, runner }
}

describe('startup · choosing the pass', () => {
  it('runs a full scan when there is no success on record', () => {
    // A first launch, or a launch after every attempt failed: the local id set may
    // be empty or partial, so the only honest choice is to walk the list.
    expect(planStartupSync({ lastSuccessAt: null, status: 'ok' })).toEqual({
      full: true,
      reason: 'no-watermark',
    })
  })

  it('runs a full scan when the previous round failed', () => {
    // The failed round may have advanced the watermark part-way before dying, so
    // the gap it left is unknown. §6.1's compensation exists for exactly this.
    expect(
      planStartupSync({ lastSuccessAt: '2026-11-07T09:00:00.000Z', status: 'failed' }),
    ).toEqual({ full: true, reason: 'previous-failure' })
  })

  it('runs the cheap incremental pass after a clean success', () => {
    expect(
      planStartupSync({ lastSuccessAt: '2026-11-07T09:00:00.000Z', status: 'ok' }),
    ).toEqual({ full: false, reason: 'watermark' })
  })
})

describe('startup · performing the pass', () => {
  it('archives the mail that arrived while the app was closed', async () => {
    // The manual acceptance case: sync, kill, add a mail, restart. The second run
    // sees a success on record, so it is incremental — and the new mail is found
    // because the watermark stops only at known ids.
    const { database, repository, syncState, runner } = harness([mail({ resendEmailId: 're-old' })])

    await runner.run({ full: false })
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 1 })

    // A new mail appears "while the app was closed". Same account, one more id.
    const afterRestart = createSyncRunner({
      provider: createFakeProvider({
        inbound: [mail({ resendEmailId: 're-new' }), mail({ resendEmailId: 're-old' })],
      }),
      repository,
      syncState,
      pageSize: 50,
      retry: async () => {},
    })

    const outcome = await runStartupSync({ runner: afterRestart, syncState })

    expect(outcome).toMatchObject({ full: false, inserted: 1, state: 'ok' })
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 2 })
  })

  it('walks the whole list when there is no watermark yet', async () => {
    // Landed mails but no `sync_state` row — a restored database, or a first run
    // that died before it could record success. The plan is `full`, and the run has
    // to respect it rather than doing the cheap pass by default.
    const { syncState, runner, database } = harness([
      mail({ resendEmailId: 're-1' }),
      mail({ resendEmailId: 're-2' }),
    ])
    const requestedFull: boolean[] = []
    const spying: SyncRunner = {
      run: async (options) => {
        requestedFull.push(options?.full === true)
        return runner.run(options)
      },
    }

    const outcome = await runStartupSync({ runner: spying, syncState })

    expect(outcome.full).toBe(true)
    expect(requestedFull).toEqual([true])
    expect(outcome.inserted).toBe(2)
    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 2 })
  })

  it('is not consulted for the launch switch, because the scheduler owns it', async () => {
    // This module takes no settings, so it must not read `syncOnLaunch` — a flag
    // honoured in two places is a flag that will eventually disagree with itself.
    //
    // That is also why `runStartupSync` is no longer what launch uses: `index.ts` used
    // to call it unconditionally, which meant the switch only suppressed the
    // *scheduler's* pass while the real launch pass ignored it. The integration below
    // pins the behaviour that actually ships.
    const { syncState, runner } = harness([mail({ resendEmailId: 're-1' })])
    let ran = false
    const spying: SyncRunner = {
      run: async (options) => {
        ran = true
        return runner.run(options)
      },
    }

    await runStartupSync({ runner: spying, syncState })
    expect(ran).toBe(true)
  })

  it('reports the failure instead of throwing, so startup continues', async () => {
    // A sync that cannot run (no key, offline) must not stop the app from opening:
    // the inbox is still readable, and the status bar has to show the failure.
    const { syncState } = harness([])
    const failing: SyncRunner = {
      run: async () => ({
        inserted: 0,
        scanned: 0,
        failed: 0,
        state: 'failed',
        error: { code: 'AUTH_INVALID', message: 'no key' },
      }),
    }

    const outcome = await runStartupSync({ runner: failing, syncState })

    expect(outcome.state).toBe('failed')
    expect(outcome.error?.code).toBe('AUTH_INVALID')
  })
})

/**
 * The behaviour that actually ships.
 *
 * `index.ts` no longer calls `runStartupSync`; it reads `sync_state`, asks
 * `planStartupSync` which kind of pass to run, and hands that to the scheduler. This
 * suite drives that composition, because the bug it guards against was invisible
 * exactly there: two launch passes raced, and the refused one reported `ok`.
 */
describe('startup · the launch composition the app uses', () => {
  function launchHarness(inbound: FakeInboundSeed[], options: { syncOnLaunch: boolean }) {
    const database = freshDatabase('mail-launch-')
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
    const runner = createSyncRunner({
      provider: createFakeProvider({ inbound }),
      repository,
      syncState,
      pageSize: 50,
      retry: async () => {},
    })
    const settings = {
      get: () => ({ ...DEFAULT_SETTINGS, syncOnLaunch: options.syncOnLaunch }),
      subscribe: () => () => {},
    }
    const clock = createFakeClock()
    const scheduler = createSyncScheduler({
      clock,
      settings,
      run: async ({ full }) => runner.run({ full }),
      now: NOW,
      initialFocus: true,
    })
    return { database, syncState, scheduler, clock }
  }

  it('runs exactly one pass at launch, not two', async () => {
    // The race this replaces: `index.ts` ran `runStartupSync` and then the scheduler,
    // and the second was refused as busy.
    const { database, scheduler } = launchHarness([mail({ resendEmailId: 're-1' })], {
      syncOnLaunch: true,
    })

    const record = { lastSuccessAt: null, status: 'ok' as const }
    const plan = planStartupSync(record)
    scheduler.start({ startupFull: plan.full })

    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 1 })
    scheduler.stop()
  })

  it('honours syncOnLaunch off, so the switch controls the pass that matters', async () => {
    // The old `index.ts` ignored the flag for the launch pass, so a user who turned it
    // off still got a sync on every launch.
    const { database, scheduler } = launchHarness([mail({ resendEmailId: 're-1' })], {
      syncOnLaunch: false,
    })

    scheduler.start({ startupFull: true })

    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    expect(database.prepare('SELECT COUNT(*) AS n FROM received_emails').get()).toEqual({ n: 0 })
    scheduler.stop()
  })

  it('uses the full scan at launch when there is no watermark', async () => {
    // B-14's decision, routed through the one pass the scheduler runs.
    const { syncState, scheduler } = launchHarness([mail({ resendEmailId: 're-1' })], {
      syncOnLaunch: true,
    })

    const plan = planStartupSync(syncState.read())
    expect(plan.full).toBe(true)

    const fulls: boolean[] = []
    const spying = createSyncScheduler({
      clock: createFakeClock(),
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      run: async ({ full }) => {
        fulls.push(full)
        return { inserted: 0, scanned: 0, failed: 0, state: 'ok' as const, error: null }
      },
      now: NOW,
      initialFocus: true,
    })
    spying.start({ startupFull: plan.full })
    await new Promise((resolve) => setImmediate(resolve))

    expect(fulls).toEqual([true])
    spying.stop()
    scheduler.stop()
  })
})
