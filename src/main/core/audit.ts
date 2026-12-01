import { randomUUID } from 'node:crypto'
import type { MailDatabase } from '../db'
import type { Logger } from '../log'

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
  | 'domain.refresh'
  | 'domain.verify'
  /**
   * A file written to the attachment root (B-06).
   *
   * §7.9 requires every write to land here, and this is a *user-initiated* write that
   * creates a file outside the database — the kind of action an audit trail exists for.
   * Failed attempts are recorded too: "the archive refused to store this" is exactly as
   * worth knowing as "it stored it", and `result: 'failed'` is the column for it.
   */
  | 'attachment.download'
  /**
   * A read / starred / archived flag write (B-12).
   *
   * §7.9's rule is "所有写操作落 audit_logs", and this is a user-initiated write to the archive —
   * the same category as the credential, domain and attachment writes above. It was missing on
   * the first pass of ticket 09 and the review caught it: the rule is stated as an invariant
   * ("违反任意一条即为缺陷"), not as a per-feature checklist.
   *
   * One action for all three flags rather than three actions: they arrive through one channel
   * and one statement, and splitting them would let a reader conclude a star was unaudited
   * because the row says `mail.setFlags`.
   */
  | 'mail.setFlags'
  /**
   * A sender-identity write (C-01: `identity.create` / `update` / `setDefault`).
   *
   * Three actions rather than one `identity.write`, because these are three different
   * user intents with different consequences — promoting a default changes which address
   * future replies go out from, and an audit reader must be able to tell that from a
   * rename. `identity.update` never changes the address (`docs/v1-scope.md` §6.4).
   *
   * There is no `identity.delete`: §5 has no removal channel, and the only deletion path
   * is the domain cascade, which is a `domain` write.
   */
  | 'identity.create'
  | 'identity.update'
  | 'identity.setDefault'
  | 'outbound.draft'
  | 'outbound.send'
  | 'outbound.resolveUnknown.accept'
  | 'outbound.resolveUnknown.resend'
  | 'outbound.startupDowngrade'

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

/**
 * The slice of a logger this helper needs.
 *
 * Taken from `Logger` itself rather than re-declared: two shapes for the same
 * logger would drift the moment `LogFields` gained a field, and the drift would
 * only show up as a type error in whichever caller was not updated.
 */
export type AuditWarnLogger = Pick<Logger, 'warn'>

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
