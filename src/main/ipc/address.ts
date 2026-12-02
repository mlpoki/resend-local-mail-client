import type { AddressSetPreferenceInput } from '../../shared/schemas/address'
import { auditAction, type AuditWarnLogger, type AuditWriter } from '../core/audit'
import { listAddresses, setAddressPreference, type AddressSummary } from '../db/addresses.repo'
import type { MailDatabase } from '../db'
import type { IpcHandlerMap } from './registry'

/**
 * The `address.list` and `address.setPreference` channels (`docs/v1-scope.md` §5, B-09).
 */
export interface AddressHandlerDeps {
  database: MailDatabase
  audit?: AuditWriter
  logger?: AuditWarnLogger
  now?: () => Date
}

export function createAddressHandlers(deps: AddressHandlerDeps): IpcHandlerMap {
  const { database, audit, logger, now } = deps

  return {
    'address.list': (): AddressSummary[] => listAddresses(database),
    'address.setPreference': (input): void => {
      const payload = input as AddressSetPreferenceInput
      setAddressPreference(database, payload, now)
      auditAction(audit, logger, {
        action: 'address.setPreference',
        actor: 'user',
        target: payload.address.trim().toLowerCase(),
        result: 'ok',
      })
    },
  }
}
