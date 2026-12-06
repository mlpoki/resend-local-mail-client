import type { MailGetInput, MailPermanentDeleteInput, MailPermanentDeleteOutput, MailSetFlagsInput } from '../../shared/schemas/mail'
import { auditAction, type AuditWarnLogger, type AuditWriter } from '../core/audit'
import type { MailRepository } from '../db/mail.repo'
import type { IpcHandlerMap } from './registry'

/**
 * The `mail.setFlags` channel (`docs/v1-scope.md` §5, B-12).
 *
 * One call into the repository, which owns the partial-update rule and the `DATABASE_ERROR`
 * mapping — B-12's rollback depends on that code arriving intact, so the only thing this
 * module could usefully do wrong is swallow it. It does not catch.
 *
 * §5 lists the answer as `void`, so the handler returns nothing: an echo of the new flags
 * would tempt the renderer to trust the reply instead of re-reading the row, and the whole
 * point of the optimistic update is that the list is the truth.
 *
 * **Auditing.** §7.9 requires every write to land in `audit_logs`, so this writes one row per
 * accepted change. Two details are deliberate:
 *
 *  - **The audit row is written *after* the repository call succeeds.** A failed write would
 *    otherwise be recorded as one, and §8's dialog would be accompanied by a log entry claiming
 *    the change happened.
 *  - **A failed audit insert does not fail the request.** `auditAction` downgrades it to a
 *    warning: the flag write already happened, and undoing it because the audit table was full
 *    would be the wrong trade. This is the same policy `credential.*` and `domain.*` use, via
 *    the same helper, so it cannot drift.
 *
 * The target is the mail id — never the subject, the body or an address. `audit_logs` is a
 * record of *what was done*, not a second copy of the mail.
 */
export interface MailFlagHandlerDeps {
  repository: MailRepository
  /** The B-12 write path is audited, so it needs the writer. */
  audit?: AuditWriter
  logger?: AuditWarnLogger
  /** Best-effort attachment file cleanup when emptying trash. */
  unlinkFile?: (filePath: string) => Promise<void>
}

export function createMailFlagHandlers(deps: MailFlagHandlerDeps): IpcHandlerMap {
  const { repository, audit, logger, unlinkFile } = deps

  async function deleteFiles(paths: string[]): Promise<number> {
    let filesDeleted = 0
    if (unlinkFile) {
      for (const path of paths) {
        try {
          await unlinkFile(path)
          filesDeleted++
        } catch {
          // Missing or locked files do not roll back the committed database deletion.
        }
      }
    }
    return filesDeleted
  }

  return {
    'mail.setFlags': (input): void => {
      const { id } = input as MailSetFlagsInput
      repository.setFlags(input as MailSetFlagsInput)
      auditAction(audit, logger, {
        action: 'mail.setFlags',
        actor: 'user',
        target: id,
        result: 'ok',
      })
    },
    'mail.softDelete': (input): void => {
      const { id } = input as MailGetInput
      repository.softDelete(id)
      auditAction(audit, logger, {
        action: 'mail.softDelete',
        actor: 'user',
        target: id,
        result: 'ok',
      })
    },
    'mail.restore': (input): void => {
      const { id } = input as MailGetInput
      repository.restore(id)
      auditAction(audit, logger, {
        action: 'mail.restore',
        actor: 'user',
        target: id,
        result: 'ok',
      })
    },
    'mail.permanentDelete': async (input): Promise<MailPermanentDeleteOutput> => {
      const { id } = input as MailPermanentDeleteInput
      const outcome = repository.permanentDelete(id)
      const filesDeleted = await deleteFiles(outcome.attachmentPaths)
      auditAction(audit, logger, { action: 'mail.permanentDelete', actor: 'user', target: id, result: 'ok' })
      return { filesDeleted }
    },
    'mail.emptyTrash': async (): Promise<{ deletedCount: number }> => {
      const outcome = repository.emptyTrash()
      await deleteFiles(outcome.attachmentPaths)
      auditAction(audit, logger, {
        action: 'mail.emptyTrash',
        actor: 'user',
        target: 'trash',
        result: 'ok',
      })
      return { deletedCount: outcome.deletedCount }
    },
  }
}
