import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { createSyncRunner, type RetrySchedule } from '../../src/main/core/sync/runner'
import { createFakeProvider, type FakeInboundSeed } from '../../src/main/resend/fake-provider'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-02: the executor that turns provider pages into rows.
 *
 * The four acceptance facts this file pins, in the words of the ticket:
 *
 *  - 3 封新信全入库;
 *  - 第 2 封 `get` 抛错时该条 `sync_status='failed'` 其余成功;
 *  - 单页 429 三次后本轮标 `sync_state='failed'`;
 *  - 重复返回同一 ID 只产生一行.
 *
 * Plus the one the spec adds and the ticket implies: a write failure rolls the
 * transaction back and leaves `sync_state` un-advanced, so the next pass retries
 * rather than believing it is done (ADR-0003's whole point).
 *
 * The retry schedule is injected as *zero-delay*, so "1s/4s/16s" is asserted as
 * data — the runner is asked for three delays and the test reads them — instead of
 * making the suite wait 21 real seconds.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

/** The documented backoff, recorded rather than slept through. */
function recordingSchedule(): { schedule: RetrySchedule; delays: number[] } {
  const delays: number[] = []
  return {
    delays,
    schedule: async (attempt) => {
      delays.push(attempt.delayMs)
      // No real wait: the interval is what matters, not the wall clock.
    },
  }
}

function mail(overrides: Partial<FakeInboundSeed> = {}): FakeInboundSeed {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    subject: 'Hello',
    createdAt: '2026-11-07T11:00:00.000Z',
    text: 'body',
    ...overrides,
  }
}

function harness(options: {
  inbound?: FakeInboundSeed[]
  failGetFor?: Record<string, { statusCode: number; message: string }>
  failListTimes?: { count: number; failure: { statusCode: number; message: string } }
  database?: MailDatabase
  pageSize?: number
}) {
  const database = options.database ?? freshDatabase('mail-sync-')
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
    ...(options.inbound === undefined ? {} : { inbound: options.inbound }),
    ...(options.failGetFor === undefined ? {} : { failGetFor: options.failGetFor }),
    ...(options.failListTimes === undefined ? {} : { failListTimes: options.failListTimes }),
  })
  const retries = recordingSchedule()
  const runner = createSyncRunner({
    provider,
    repository,
    syncState,
    pageSize: options.pageSize ?? 50,
    retry: retries.schedule,
  })
  return { database, repository, syncState, provider, runner, retries }
}

function emailCount(database: MailDatabase): number {
  return (database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }).n
}

function syncRow(database: MailDatabase) {
  return database.prepare("SELECT * FROM sync_state WHERE resource = 'received_emails'").get() as
    | Record<string, unknown>
    | undefined
}

describe('sync runner · the happy path', () => {
  it('archives three new mails and reports what it did', async () => {
    const { database, runner } = harness({
      inbound: [
        mail({ resendEmailId: 're-3', createdAt: '2026-11-07T12:00:00.000Z' }),
        mail({ resendEmailId: 're-2', createdAt: '2026-11-07T11:30:00.000Z' }),
        mail({ resendEmailId: 're-1', createdAt: '2026-11-07T11:00:00.000Z' }),
      ],
    })

    const outcome = await runner.run({ full: false })

    expect(outcome.inserted).toBe(3)
    expect(outcome.scanned).toBe(3)
    expect(outcome.state).toBe('ok')
    expect(emailCount(database)).toBe(3)
  })

  it('records the success time and the oldest id it saw', async () => {
    // §4's `sync_state`: `last_success_at` plus a cursor hint. The hint is the
    // *oldest* new id, because the list is newest-first.
    const { database, runner } = harness({
      inbound: [
        mail({ resendEmailId: 're-2', createdAt: '2026-11-07T12:00:00.000Z' }),
        mail({ resendEmailId: 're-1', createdAt: '2026-11-07T11:00:00.000Z' }),
      ],
    })

    const outcome = await runner.run({ full: false })

    // The runner *reports* the watermark hint; the service writes it. That split is what
    // gives `sync_state` a single owner, so this asserts the reported value rather than
    // the row — the row-level behaviour is covered in `sync-service.test.ts`.
    expect(outcome.lastSeenId).toBe('re-1')
  })

  it('takes no second row when the same mail comes back on a later page', async () => {
    // "重复返回同一 ID 只产生一行". Two pages that overlap is the shape a naive
    // adapter produces when it re-sends a cursor.
    const { database, runner } = harness({
      inbound: [mail({ resendEmailId: 're-1' }), mail({ resendEmailId: 're-1' })],
    })

    await runner.run({ full: false })

    expect(emailCount(database)).toBe(1)
  })
})

describe('sync runner · repeating a sync', () => {
  it.each([false, true])('skips emptied trash on later scans (full=%s)', async (full) => {
    const { runner, repository, database } = harness({ inbound: [mail()] })
    await runner.run({ full: false })
    repository.softDelete('local-1')
    expect(repository.emptyTrash().deletedCount).toBe(1)
    expect((await runner.run({ full })).inserted).toBe(0)
    expect(emailCount(database)).toBe(0)
  })

  it.each([false, true])('honors deletion while a detail retry is in flight (failure=%s)', async (fail) => {
    const { database, runner, repository, provider } = harness({ inbound: [mail()] })
    const get = provider.getInbound.bind(provider)
    provider.getInbound = async () => { throw new Error('unavailable') }
    await runner.run({ full: false })
    expect(emailCount(database)).toBe(1)
    provider.getInbound = async (id, options) => {
      repository.permanentDelete('local-1')
      if (fail) throw new Error('unavailable')
      return get(id, options)
    }
    const retried = await runner.run({ full: true })
    expect(retried.inserted).toBe(0)
    expect(emailCount(database)).toBe(0)
    for (const full of [false, true]) {
      expect((await runner.run({ full })).state).toBe('ok')
      expect(emailCount(database)).toBe(0)
    }
  })

  it('adds nothing on a second and third pass', async () => {
    // The acceptance line "连续触发同步 3 次，行数不变".
    const { database, runner } = harness({
      inbound: [mail({ resendEmailId: 're-1' }), mail({ resendEmailId: 're-2' })],
    })

    const first = await runner.run({ full: false })
    const second = await runner.run({ full: false })
    const third = await runner.run({ full: false })

    expect(first.inserted).toBe(2)
    expect(second.inserted).toBe(0)
    expect(third.inserted).toBe(0)
    expect(emailCount(database)).toBe(2)
  })

  it('stops early once three known ids are hit in a row', async () => {
    // ADR-0003's cheap pass: without the early stop every poll would walk the whole
    // account. Six known mails, so the third page must never be requested.
    const inbound = Array.from({ length: 6 }, (_unused, index) =>
      mail({
        resendEmailId: `re-${String(index)}`,
        createdAt: `2026-11-07T1${String(9 - index)}:00:00.000Z`,
        text: 'body',
      }),
    )
    const { runner, provider } = harness({ inbound })
    const listCalls: string[] = []
    const original = provider.listInbound.bind(provider)
    provider.listInbound = async (input) => {
      listCalls.push(input.after ?? '(first)')
      return original(input)
    }

    await runner.run({ full: false })
    listCalls.length = 0
    await runner.run({ full: false })

    // One page is enough: its first three items are all known.
    expect(listCalls).toHaveLength(1)
  })

  it('walks the whole list when asked for a full scan', async () => {
    const inbound = Array.from({ length: 6 }, (_unused, index) =>
      mail({
        resendEmailId: `re-${String(index)}`,
        createdAt: `2026-11-07T1${String(9 - index)}:00:00.000Z`,
      }),
    )
    // Two per page, so "walk the whole list" means more than one request even
    // though every mail is already known — which is exactly what the streak would
    // otherwise cut short.
    const { runner, provider } = harness({ inbound, pageSize: 2 })
    const listCalls: string[] = []
    const original = provider.listInbound.bind(provider)
    provider.listInbound = async (input) => {
      listCalls.push(input.after ?? '(first)')
      return original(input)
    }

    await runner.run({ full: false })
    listCalls.length = 0
    const outcome = await runner.run({ full: true })

    // Three pages of two, then the end: the streak is ignored entirely.
    expect(listCalls).toHaveLength(3)
    expect(outcome.scanned).toBe(6)
    expect(outcome.inserted).toBe(0)
  })
})

describe('sync runner · one bad mail does not sink the batch', () => {
  it('marks only the failing mail failed and archives the rest', async () => {
    const { database, runner } = harness({
      inbound: [
        mail({ resendEmailId: 're-3', createdAt: '2026-11-07T12:00:00.000Z' }),
        mail({ resendEmailId: 're-2', createdAt: '2026-11-07T11:30:00.000Z' }),
        mail({ resendEmailId: 're-1', createdAt: '2026-11-07T11:00:00.000Z' }),
      ],
      failGetFor: { 're-2': { statusCode: 500, message: 'boom' } },
    })

    const outcome = await runner.run({ full: false })

    expect(outcome.inserted).toBe(2)
    expect(outcome.failed).toBe(1)
    // The round is still a success: §6.1 rule 1 says one failure does not end it.
    expect(outcome.state).toBe('ok')

    const rows = database
      .prepare('SELECT resend_email_id, sync_status FROM received_emails ORDER BY resend_email_id DESC')
      .all() as { resend_email_id: string; sync_status: string }[]
    expect(rows).toEqual([
      { resend_email_id: 're-3', sync_status: 'complete' },
      { resend_email_id: 're-2', sync_status: 'failed' },
      { resend_email_id: 're-1', sync_status: 'complete' },
    ])
  })

  it('retries the failed mail on the next pass instead of skipping it', async () => {
    // The failed row is excluded from `knownIds`, so the next cheap pass sees it as
    // new again. This is the difference between "retried on the next poll" and
    // "blank until the daily full scan".
    const { database } = harness({ inbound: [mail({ resendEmailId: 're-1' })] })
    let failNextGet = true
    const provider = createFakeProvider({
      inbound: [mail({ resendEmailId: 're-1' })],
      failGetFor: {},
    })
    const original = provider.getInbound.bind(provider)
    provider.getInbound = async (id, opts) => {
      if (failNextGet) {
        failNextGet = false
        throw Object.assign(new Error('boom'), { name: 'AppErrorException', code: 'UNKNOWN_ERROR' })
      }
      return original(id, opts)
    }
    const runner = createSyncRunner({
      provider,
      repository: createMailRepository({
        database,
        now: NOW,
        newId: () => 'local-1',
      }),
      syncState: createSyncStateRepository({ database, now: NOW }),
      pageSize: 50,
      retry: recordingSchedule().schedule,
    })

    const first = await runner.run({ full: false })
    expect(first.failed).toBe(1)

    const second = await runner.run({ full: false })
    // `inserted` stays 0 because the retry *repairs* the existing row rather than
    // creating a second one — that is the idempotence the UNIQUE constraint and the
    // repository's upsert exist for.
    expect(second.inserted).toBe(0)
    expect(second.failed).toBe(0)
    expect(second.scanned).toBe(1)
    expect(emailCount(database)).toBe(1)
    const row = database
      .prepare("SELECT sync_status, text_body FROM received_emails WHERE resend_email_id = 're-1'")
      .get() as Record<string, unknown>
    expect(row).toMatchObject({ sync_status: 'complete', text_body: 'body' })
  })
})

describe('sync runner · page failures and backoff', () => {
  it('retries a 429 page with 1s, 4s and 16s before giving up', async () => {
    const { database, runner, retries } = harness({
      inbound: [mail({ resendEmailId: 're-1' })],
      // More failures than the budget, so the round really has to give up.
      failListTimes: { count: 99, failure: { statusCode: 429, message: 'Too many requests' } },
    })

    const outcome = await runner.run({ full: false })

    // Three waits, in this order: the spec's 1s / 4s / 16s.
    expect(retries.delays).toEqual([1_000, 4_000, 16_000])
    // Three retries + the original attempt.
    expect(outcome.state).toBe('failed')
    expect(outcome.error?.code).toBe('RATE_LIMITED')

    // No watermark hint on a failed round: there is nothing to advance to.
    expect(outcome.lastSeenId).toBeUndefined()
    expect(database).toBeDefined()
  })

  it('recovers when a retry succeeds', async () => {
    // Two failures, then success: the retry path cannot be "always gives up".
    const { runner, retries } = harness({
      inbound: [mail({ resendEmailId: 're-1' })],
      failListTimes: { count: 2, failure: { statusCode: 429, message: 'Too many requests' } },
    })

    const outcome = await runner.run({ full: false })

    expect(outcome.state).toBe('ok')
    expect(outcome.inserted).toBe(1)
    expect(retries.delays).toEqual([1_000, 4_000])
  })

  it('does not retry a failure that retrying cannot fix', async () => {
    // A revoked key must surface as AUTH_INVALID immediately: three retries of an
    // authentication failure only delay telling the user to replace the key.
    const { runner, retries } = harness({
      inbound: [],
      failListTimes: { count: 99, failure: { statusCode: 401, message: 'API key is invalid' } },
    })

    const outcome = await runner.run({ full: false })

    expect(retries.delays).toEqual([])
    expect(outcome.state).toBe('failed')
    expect(outcome.error?.code).toBe('AUTH_INVALID')
  })

  it('reports a failure with its code, leaving the recorded success to the service', async () => {
    // The UI distinguishes "已同步" from "同步失败" using `lastSuccessAt`; keeping it
    // across a failure is now a service-level rule (see `sync-service.test.ts`), because
    // the service is the only thing that writes `sync_state`.
    const { syncState, repository, retries } = harness({})
    const failing = createSyncRunner({
      provider: createFakeProvider({
        inbound: [],
        failListTimes: { count: 99, failure: { statusCode: 500, message: 'server' } },
      }),
      repository,
      syncState,
      pageSize: 50,
      retry: retries.schedule,
    })

    syncState.recordSuccess({ lastSeenId: 're-old', at: '2026-11-07T09:00:00.000Z' })
    const outcome = await failing.run({ full: false })

    expect(outcome.state).toBe('failed')
    expect(outcome.error?.code).toBe('UNKNOWN_ERROR')
  })
})

describe('sync runner · write failures', () => {
  it('rolls the mail back and does not advance sync_state', async () => {
    // ADR-0003's failure mode: "the cursor advanced but the write failed" is silent,
    // permanent mail loss. The state is only advanced by a round that finished.
    const { database, runner } = harness({
      inbound: [mail({ resendEmailId: 're-1' })],
    })
    database.exec('DROP TRIGGER received_emails_ai')
    database.exec(
      "CREATE TRIGGER received_emails_ai AFTER INSERT ON received_emails BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )

    const outcome = await runner.run({ full: false })

    expect(outcome.state).toBe('failed')
    expect(outcome.inserted).toBe(0)
    // The mail is gone, which is the runner's own guarantee (one transaction).
    expect(emailCount(database)).toBe(0)
    // `sync_state` is not touched here: recording the failure is the service's job, and
    // asserting it in both layers is how the two started disagreeing.
    expect(syncRow(database)).toBeUndefined()
  })
})

describe('sync runner · empty account', () => {
  it('succeeds on an account with no mail', async () => {
    // An empty list is not an error, and it must still stamp a success time:
    // "已同步但暂无来信" is a real state the UI has to be able to show.
    const { database, runner } = harness({ inbound: [] })

    const outcome = await runner.run({ full: false })

    expect(outcome.state).toBe('ok')
    expect(outcome.scanned).toBe(0)
    expect(outcome.inserted).toBe(0)
    // An empty account has no watermark to report; the service still records the success
    // (see `sync-service.test.ts`), which is what makes "已同步但暂无来信" possible.
    expect(outcome.lastSeenId).toBeNull()
    expect(emailCount(database)).toBe(0)
  })
})
