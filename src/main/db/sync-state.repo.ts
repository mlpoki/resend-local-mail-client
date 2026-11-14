import type { MailDatabase } from './index'

/**
 * `sync_state` access (`docs/v1-scope.md` §4), one row per resource.
 *
 * The table is the answer to "what does the app know about the last sync", and the
 * three fields carry three different facts that must not be conflated:
 *
 *  - `last_success_at` — the last time a round **finished**. Only a completed round
 *    writes it, so a failed round cannot make the UI claim "已同步".
 *  - `last_attempt_at` — the last time a round **started**. It exists so a failure
 *    is visible as "tried at X and failed" rather than as a stale success time.
 *  - `status` — `ok` / `failed`, and nothing finer: the *reason* is in
 *    `error_message`, which the status channel hands to the renderer.
 *
 * ADR-0003: `last_seen_id` is a **hint** for where to start the next pass, never a
 * correctness boundary. Nothing here compares it against anything.
 */

/** The resource key for received mail. One value, so a typo is a compile error. */
export const RECEIVED_EMAILS_RESOURCE = 'received_emails'

/**
 * How a round's state reads on disk.
 *
 * `syncing` exists because the two-value version could not describe a round in flight
 * honestly. Audit of a real archive caught it: a hard kill mid-round left
 * `status='failed'` with `error_message=NULL`, which the UI can only report as "failed
 * for an unknown reason" — a thing it cannot actually know. With three values the row is
 * always one of:
 *
 *  - `syncing` — a round started. Found at startup, it means the last process died
 *    mid-round (the single-instance lock means no other process can own the archive).
 *  - `ok` — a round finished.
 *  - `failed` — a round ended in a caught error, **always** with a message.
 */
export type SyncStatusValue = 'ok' | 'failed' | 'syncing'

export interface SyncStateRecord {
  resource: string
  /** Hint only (ADR-0003). */
  lastSeenId: string | null
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  status: SyncStatusValue
  errorMessage: string | null
}

export interface SyncStateOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
  resource?: string
}

export interface SyncStateRepository {
  read(): SyncStateRecord
  /**
   * Marks a round as started: `status = 'syncing'`, fresh `last_attempt_at`, no error.
   *
   * Called when a round starts, so the row never sits on a previous `failed` while a new
   * attempt is running (which is what made a crashed round indistinguishable from a live
   * one).
   */
  recordAttempt(): void
  /** Stamps `last_success_at`, `last_attempt_at` and `status = 'ok'`. */
  recordSuccess(input: { lastSeenId?: string | null; at?: string }): void
  /** Stamps `last_attempt_at`, `status = 'failed'` and the message. Keeps `last_success_at`. */
  recordFailure(input: { message: string; at?: string }): void
}

interface SyncRow {
  resource: string
  last_seen_id: string | null
  last_success_at: string | null
  last_attempt_at: string | null
  status: string
  error_message: string | null
}

function toRecord(row: SyncRow | undefined, resource: string): SyncStateRecord {
  if (row === undefined) {
    // No row yet: "never attempted". Distinct from "attempted and failed", which
    // is what the UI needs to tell apart from a fresh install.
    return {
      resource,
      lastSeenId: null,
      lastSuccessAt: null,
      lastAttemptAt: null,
      status: 'ok',
      errorMessage: null,
    }
  }
  return {
    resource: row.resource,
    lastSeenId: row.last_seen_id,
    lastSuccessAt: row.last_success_at,
    lastAttemptAt: row.last_attempt_at,
    status:
      row.status === 'failed' ? 'failed' : row.status === 'syncing' ? 'syncing' : 'ok',
    errorMessage: row.error_message,
  }
}

export function createSyncStateRepository(options: SyncStateOptions): SyncStateRepository {
  const database = options.database
  const now = options.now ?? (() => new Date())
  const resource = options.resource ?? RECEIVED_EMAILS_RESOURCE

  const readStatement = database.prepare('SELECT * FROM sync_state WHERE resource = ?')
  const upsertStatement = database.prepare(
    `INSERT INTO sync_state
       (resource, last_seen_id, last_success_at, last_attempt_at, status, error_message)
     VALUES (@resource, @lastSeenId, @lastSuccessAt, @lastAttemptAt, @status, @errorMessage)
     ON CONFLICT (resource) DO UPDATE SET
       last_seen_id = excluded.last_seen_id,
       last_success_at = excluded.last_success_at,
       last_attempt_at = excluded.last_attempt_at,
       status = excluded.status,
       error_message = excluded.error_message`,
  )

  function read(): SyncStateRecord {
    const row = readStatement.get(resource) as SyncRow | undefined
    return toRecord(row, resource)
  }

  function write(next: SyncStateRecord): void {
    upsertStatement.run({
      resource: next.resource,
      lastSeenId: next.lastSeenId,
      lastSuccessAt: next.lastSuccessAt,
      lastAttemptAt: next.lastAttemptAt,
      status: next.status,
      errorMessage: next.errorMessage,
    })
  }

  return {
    read,

    recordAttempt() {
      const current = read()
      write({
        ...current,
        lastAttemptAt: now().toISOString(),
        // A new attempt supersedes the previous outcome: a stale error while a fresh
        // round runs reads as "still broken", and leaving `failed` in place made a
        // crashed round look like a live one.
        status: 'syncing',
        errorMessage: null,
      })
    },

    recordSuccess(input) {
      const current = read()
      const at = input.at ?? now().toISOString()
      write({
        ...current,
        lastSeenId: input.lastSeenId === undefined ? current.lastSeenId : input.lastSeenId,
        lastSuccessAt: at,
        lastAttemptAt: at,
        status: 'ok',
        errorMessage: null,
      })
    },

    recordFailure(input) {
      const current = read()
      write({
        ...current,
        lastAttemptAt: input.at ?? now().toISOString(),
        status: 'failed',
        // `last_success_at` is deliberately carried over: the user's last good sync
        // still happened, and blanking it would make the UI forget it ever worked.
        errorMessage: input.message,
      })
    },
  }
}
