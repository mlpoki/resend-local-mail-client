import type { MailGetInput } from '../../shared/schemas/mail'
import type { MailDetail } from '../../shared/schemas/mail-detail'
import { getMailDetail } from '../db/mail-detail.query'
import type { MailDatabase } from '../db'
import type { IpcHandlerMap } from './registry'

/**
 * The `mail.get` channel (`docs/v1-scope.md` §5, B-11).
 *
 * Thin, like every IPC module here: the router validated the payload against `mailGetInput`
 * before this runs, and the query owns the shape. What lives here is the wiring — where the
 * database comes from — so `db/mail-detail.query.ts` stays a function of `(database, input)` that a
 * test or a script can call without Electron. `ipc/mail-list.ts` has the same shape for the same
 * reason.
 *
 * **A read is not audited.** §7.9's rule is "所有写操作落 audit_logs", and opening a detail writes
 * nothing. An audit row per open would grow without bound and record nothing an operator could act
 * on — the same reasoning that keeps `mail.list` out of the table.
 *
 * An earlier version accepted an optional `audit` and `logger` "for a later ticket". They were
 * never read, which made the dependency list describe a module that did not exist; when a write
 * does land here, it can take the writer it needs at that point.
 */
export interface MailDetailHandlerDeps {
  database: MailDatabase
}

export function createMailDetailHandlers(deps: MailDetailHandlerDeps): IpcHandlerMap {
  const { database } = deps

  return {
    'mail.get': (input): MailDetail => getMailDetail(database, input as MailGetInput),
  }
}
