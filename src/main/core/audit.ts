import { randomUUID } from 'node:crypto'
import type { MailDatabase } from '../db'

/**
 * `audit_logs` writer for the actions `docs/v1-scope.md` §7.9 requires every
 * write to record ("所有写操作落 audit_logs").
 *
 * The table already exists in the baseline schema, so this is a thin, typed
 * door onto it rather than a new concept. Only actions the spec names get an
 * audit row; the module deliberately has no generic "log anything" escape hatch.
 */
export type AuditActor = 'user' | 'system'

/** Actions that must be auditable. Extended as later tasks add write paths. */
export type AuditAction =
  | 'credential.set'
  | 'credential.clear'
  | 'domain.create'
  | 'domain.verify'

export interface AuditEntry {
  action: AuditAction
  actor: AuditActor
  /** What was acted on: an id, a channel name, a resource key. Never a secret. */
  target?: string
  result: 'ok' | 'failed'
}

export interface AuditWriter {
  record(entry: AuditEntry): void
}

export interface AuditWriterOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
  /** Id generator, injected for the same reason. */
  newId?: () => string
}

export function createAuditWriter(options: AuditWriterOptions): AuditWriter {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())

  return {
    record(entry) {
      options.database
        .prepare(
          `INSERT INTO audit_logs (id, action, actor, target, result, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId(),
          entry.action,
          entry.actor,
          entry.target ?? null,
          entry.result,
          now().toISOString(),
        )
    },
  }
}

/**
 * An audit writer that cannot fail the caller.
 *
 * A credential save must not be undone because the audit insert failed: the key
 * is protected and the user asked for it. The failure is reported to the caller
 * so it can be logged, but the write proceeds.
 */
export function recordQuietly(writer: AuditWriter | undefined, entry: AuditEntry): string | null {
  if (writer === undefined) return null
  try {
    writer.record(entry)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The slice of a logger this helper needs; avoids importing the whole module. */
export interface AuditWarnLogger {
  warn(fields: { module?: string; operation: string; message?: string }): void
}

/**
 * Records an audited action, downgrading a write failure to a warning.
 *
 * Lives here rather than beside each caller because the failure policy is the
 * point: the action already happened, so an audit insert that fails must not undo
 * it — but it must not pass silently either. `credential.*` and `domain.*` share
 * this one implementation so the policy cannot drift between them.
 */
export function auditAction(
  writer: AuditWriter | undefined,
  logger: AuditWarnLogger | undefined,
  entry: AuditEntry,
): void {
  const failure = recordQuietly(writer, entry)
  if (failure === null) return
  logger?.warn({
    module: 'audit',
    operation: entry.action,
    message: `Could not write the audit row: ${failure}`,
  })
}
