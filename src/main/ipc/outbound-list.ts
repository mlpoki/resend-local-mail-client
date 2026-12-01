import type { OutboundListInput } from '../../shared/schemas/outbound'
import type { OutboundListPage } from '../../shared/schemas/outbound-types'
import type { OutboundRepository } from '../db/outbound.repo'
import type { IpcHandlerMap } from './registry'

export interface OutboundListHandlerDeps {
  repository: Pick<OutboundRepository, 'list'>
}

export function createOutboundListHandlers(deps: OutboundListHandlerDeps): IpcHandlerMap {
  return {
    'outbound.list': (input): OutboundListPage => {
      const { cursor, limit } = input as OutboundListInput
      return deps.repository.list({ cursor, limit })
    },
  }
}
