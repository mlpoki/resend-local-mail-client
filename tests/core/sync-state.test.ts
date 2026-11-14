import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createSyncStateRepository } from '../../src/main/db/sync-state.repo'
import { planStartupSync } from '../../src/main/core/sync/startup'

/**
 * `sync_state` must never be *unreadable as a fact*.
 *
 * Audit of a real archive caught this: a hard kill during the launch round left
 * `status='failed'` with `error_message=NULL`, and the row looked identical to "a round
 * started and is still running". Both are indistinguishable from "failed for an unknown
 * reason", which is not a thing the UI can honestly report.
 *
 * The fix is a third state: `syncing`. An attempt that starts records `syncing`, only a
 * finished round records `ok`, and only a caught error records `failed` *with* a message.
 * A `syncing` row found at startup therefore means "the previous process died mid-round",
 * which is exactly the case B-14's full compensation exists for.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-14T12:00:00.000Z')

function repo() {
  return createSyncStateRepository({ database: freshDatabase('mail-syncstate-'), now: NOW })
}

describe('sync_state · the third state', () => {
  it('records an attempt as syncing, not as a stale failure', () => {
    const state = repo()
    state.recordFailure({ message: 'boom' })
    state.recordAttempt()

    const record = state.read()
    expect(record.status).toBe('syncing')
    // The old error is gone, because this attempt supersedes it.
    expect(record.errorMessage).toBeNull()
  })

  it('keeps a started-but-unfinished row readable after a hard kill', () => {
    // Nothing runs after a SIGKILL: the row is whatever the last completed write said.
    const database = freshDatabase('mail-syncstate-')
    const state = createSyncStateRepository({ database, now: NOW })
    state.recordAttempt()

    // A brand-new repository over the same file is what a restart sees.
    const afterCrash = createSyncStateRepository({ database, now: NOW }).read()
    expect(afterCrash.status).toBe('syncing')
    expect(afterCrash.lastAttemptAt).toBe('2026-11-14T12:00:00.000Z')
    expect(afterCrash.lastSuccessAt).toBeNull()
  })

  it('never reports failed without a message', () => {
    // The audited bug, as an invariant: `failed` and a reason travel together.
    const state = repo()
    state.recordFailure({ message: 'network down' })

    const record = state.read()
    expect(record.status).toBe('failed')
    expect(record.errorMessage).toBe('network down')
  })

  it('a finished round clears syncing', () => {
    const state = repo()
    state.recordAttempt()
    state.recordSuccess({ lastSeenId: 're-1' })

    expect(state.read().status).toBe('ok')
  })
})

describe('sync_state · a crashed round triggers the full scan', () => {
  it('treats a leftover syncing row as an unfinished round', () => {
    // `syncing` at startup cannot mean a live round: no other process can own the
    // archive (single-instance lock), so it is the corpse of the last one.
    expect(planStartupSync({ lastSuccessAt: '2026-11-14T09:00:00.000Z', status: 'syncing' })).toEqual({
      full: true,
      reason: 'previous-failure',
    })
  })

  it('still treats a clean ok as incremental', () => {
    expect(planStartupSync({ lastSuccessAt: '2026-11-14T09:00:00.000Z', status: 'ok' })).toEqual({
      full: false,
      reason: 'watermark',
    })
  })
})
