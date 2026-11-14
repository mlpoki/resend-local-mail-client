import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import { createSyncScheduler } from '../../src/main/core/sync/scheduler'
import { createSyncService } from '../../src/main/core/sync/service'
import { createFakeClock } from './fake-clock'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { planStartupSync } from '../../src/main/core/sync/startup'
import { createFakeProvider, type FakeInboundSeed } from '../../src/main/resend/fake-provider'
import type { MailDatabase } from '../../src/main/db'
import type { AppSettings } from '../../src/shared/schemas/settings'
import { AppErrorException } from '../../src/shared/errors'

/**
 * B-14: what happens when the app comes back after being closed — or killed.
 *
 * The ticket's acceptance lines are "有水位走增量、水位缺失走 full、上一轮
 * `sync_state='failed'` 时仍重试一轮", plus the manual one: kill the process, add a
 * mail, restart, and it appears within 30 seconds.
 *
 * **What is tested is the composition that ships**, not a helper. An earlier version of
 * this file drove `runStartupSync`, which the app stopped calling once the scheduler took
 * over the launch pass — so the suite was green against dead code while the real path
 * (two racing passes, a bypassed `syncOnLaunch`) had bugs. `index.ts` now does exactly
 * three things: read `sync_state`, call {@link planStartupSync}, hand the verdict to
 * `scheduler.start`. These tests reproduce that.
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

/**
 * The app's launch wiring, minus Electron.
 *
 * Mirrors `src/main/index.ts`'s `startSync`: one `planStartupSync` call whose verdict is
 * passed to the scheduler, which is the only thing that decides *whether* to run.
 */
function launchHarness(
  inbound: FakeInboundSeed[],
  options: { syncOnLaunch?: boolean } = {},
  database: MailDatabase = freshDatabase('mail-startup-'),
) {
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
  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    syncOnLaunch: options.syncOnLaunch ?? true,
    // One tick is enough for a launch test; a short interval would only add noise.
    pollVisibleSeconds: 600,
  }
  const service = createSyncService({
    provider: async () => createFakeProvider({ inbound }),
    repository,
    syncState,
    settings: { get: () => settings, subscribe: () => () => {} },
    clock: createFakeClock(),
    now: NOW,
    mailCount: () => 0,
    receiving: async () => true,
  })
  const scheduler = service.createScheduler()

  /** Exactly what `index.ts`'s `startSync` does. */
  function launch(): void {
    const record = syncState.read()
    const plan = planStartupSync({ lastSuccessAt: record.lastSuccessAt, status: record.status })
    scheduler.start({ startupFull: plan.full })
  }

  return { database, syncState, service, scheduler, launch }
}

/** Lets the fire-and-forget launch pass settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function emailCount(database: MailDatabase): number {
  return (database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }).n
}

function stateRow(database: MailDatabase) {
  return database
    .prepare("SELECT status, error_message FROM sync_state WHERE resource = 'received_emails'")
    .get() as { status: string; error_message: string | null } | undefined
}

describe('startup · choosing the pass', () => {
  it('runs a full scan when there is no success on record', () => {
    // A first launch, or a launch after every attempt failed: the local id set may be
    // empty or partial, so the only honest choice is to walk the list.
    expect(planStartupSync({ lastSuccessAt: null, status: 'ok' })).toEqual({
      full: true,
      reason: 'no-watermark',
    })
  })

  it('runs a full scan when the previous round failed', () => {
    // The failed round may have advanced the watermark part-way before dying, so the gap
    // it left is unknown. §6.1's compensation exists for exactly this.
    expect(
      planStartupSync({ lastSuccessAt: '2026-11-07T09:00:00.000Z', status: 'failed' }),
    ).toEqual({ full: true, reason: 'previous-failure' })
  })

  it('runs a full scan when the previous process died mid-round', () => {
    // A `syncing` row at startup is a corpse, not a live round: the single-instance lock
    // means no other process can own the archive.
    expect(
      planStartupSync({ lastSuccessAt: '2026-11-07T09:00:00.000Z', status: 'syncing' }),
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
    // The manual acceptance case: sync, kill, add a mail, restart. The second launch sees
    // a success on record, so it runs incrementally — and finds the new mail because the
    // watermark stops only at known ids.
    const first = launchHarness([mail({ resendEmailId: 're-old' })])
    first.launch()
    await settle()
    expect(emailCount(first.database)).toBe(1)
    first.scheduler.stop()

    // Same archive, reopened with one more mail on the account.
    const second = launchHarness(
      [mail({ resendEmailId: 're-new' }), mail({ resendEmailId: 're-old' })],
      {},
      first.database,
    )
    second.launch()
    await settle()

    expect(emailCount(second.database)).toBe(2)
    second.scheduler.stop()
  })

  it('walks the list and records a success when there is no watermark yet', async () => {
    // Landed mails but no `sync_state` row — a restored database, or a first run that
    // died before recording success.
    const harness = launchHarness([
      mail({ resendEmailId: 're-1' }),
      mail({ resendEmailId: 're-2' }),
    ])

    harness.launch()
    await settle()

    expect(emailCount(harness.database)).toBe(2)
    expect(stateRow(harness.database)?.status).toBe('ok')
    harness.scheduler.stop()
  })

  it('runs exactly one pass at launch, not two', async () => {
    // The race this replaces: launch ran the compensation *and* started the scheduler, so
    // the loser was refused and (at the time) reported `ok`.
    const harness = launchHarness([mail({ resendEmailId: 're-1' })])
    const runs: boolean[] = []
    const realRun = harness.service.run.bind(harness.service)
    harness.service.run = async (options) => {
      runs.push(options?.full === true)
      return realRun(options)
    }

    harness.launch()
    await settle()

    expect(runs).toHaveLength(1)
    harness.scheduler.stop()
  })

  it('honours syncOnLaunch off, so the switch controls the pass that matters', async () => {
    // The old `index.ts` ignored the flag for the launch pass, so a user who turned it off
    // still got a sync on every launch.
    const harness = launchHarness([mail({ resendEmailId: 're-1' })], { syncOnLaunch: false })

    harness.launch()
    await settle()

    expect(emailCount(harness.database)).toBe(0)
    harness.scheduler.stop()
  })

  it('uses the full scan at launch when there is no watermark', async () => {
    // B-14's decision, routed through the one pass the scheduler runs.
    const harness = launchHarness([mail({ resendEmailId: 're-1' })])
    const fulls: boolean[] = []
    const realRun = harness.service.run.bind(harness.service)
    harness.service.run = async (options) => {
      fulls.push(options?.full === true)
      return realRun(options)
    }

    harness.launch()
    await settle()

    expect(fulls).toEqual([true])
    harness.scheduler.stop()
  })

  it('survives a launch pass that cannot run, so the app still opens', async () => {
    // A sync that cannot start (no key, offline) must not stop the app: the archive it
    // already has is readable, and the status bar has a state for exactly this.
    const database = freshDatabase('mail-startup-')
    const syncState = createSyncStateRepository({ database, now: NOW })
    const service = createSyncService({
      // A real `AppErrorException`, not an object with a `code` field: the summary
      // helper recognises the class, and a duck-typed fake would have asserted a code
      // the production path can never produce.
      provider: async () => {
        throw new AppErrorException('AUTH_INVALID', '还没有配置 API Key')
      },
      repository: createMailRepository({ database, now: NOW, newId: () => 'local-1' }),
      syncState,
      settings: { get: () => DEFAULT_SETTINGS, subscribe: () => () => {} },
      clock: createFakeClock(),
      now: NOW,
      mailCount: () => 0,
      receiving: async () => false,
    })
    const scheduler = service.createScheduler()

    const record = syncState.read()
    const plan = planStartupSync({ lastSuccessAt: record.lastSuccessAt, status: record.status })
    scheduler.start({ startupFull: plan.full })
    await settle()

    // No mail, but a recorded failure *with a reason* — which is what the bar renders.
    expect(emailCount(database)).toBe(0)
    expect(stateRow(database)?.status).toBe('failed')
    expect(stateRow(database)?.error_message).not.toBeNull()
    expect((await service.status()).error?.code).toBe('AUTH_INVALID')
    scheduler.stop()
  })
})
