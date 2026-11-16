import { listAddresses, type AddressSummary } from '../db/addresses.repo'
import type { MailDatabase } from '../db'
import type { IpcHandlerMap } from './registry'

/**
 * The `address.list` channel (`docs/v1-scope.md` §5, B-09).
 *
 * §5's answer shape is `{ address, count, lastReceivedAt }[]` — an array, not a page, and
 * the repository already returns exactly that. There is no pagination because the axis is
 * addresses, and an archive with a thousand *distinct* catch-all addresses is not a shape
 * this app is built for; if it ever becomes one, the fix is a distinct-count guard, not a
 * cursor the renderer has to thread through the filter chips.
 */
export interface AddressHandlerDeps {
  database: MailDatabase
}

export function createAddressHandlers(deps: AddressHandlerDeps): IpcHandlerMap {
  const { database } = deps

  return {
    'address.list': (): AddressSummary[] => listAddresses(database),
  }
}
