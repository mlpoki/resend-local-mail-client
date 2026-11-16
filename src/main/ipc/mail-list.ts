import type { MailListInput } from '../../shared/schemas/mail'
import type { MailListPage } from '../../shared/schemas/mail-types'
import { listMail, type MailQueryInput } from '../db/mail.query'
import type { MailDatabase } from '../db'
import type { IpcHandlerMap } from './registry'

/**
 * The `mail.list` channel (`docs/v1-scope.md` §5).
 *
 * Thin, like every IPC module here: the router validates the payload against
 * `mailListInput` before this runs, and the query owns the folder mapping and the cursor.
 * What this module adds is the one thing neither of them knows — where the database comes
 * from — so the query stays a function of `(database, input)` and `scripts/bench-search.ts`
 * can call it without Electron.
 *
 * The cast is to `MailQueryInput` rather than an intersection literal, so the request shape is
 * spelled once (`db/mail.query.ts`) and a schema change surfaces here as a type error.
 */
export interface MailListHandlerDeps {
  database: MailDatabase
}

export function createMailListHandlers(deps: MailListHandlerDeps): IpcHandlerMap {
  const { database } = deps

  return {
    'mail.list': (input): MailListPage => listMail(database, input as MailListInput as MailQueryInput),
  }
}
