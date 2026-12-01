import type { OutboundSendInput } from '../../shared/schemas/outbound'
import type { OutboundStatus } from '../../shared/schemas/outbound-types'
import type { SendService } from '../core/send'
import type { IpcHandlerMap } from './registry'

export interface OutboundSendHandlerDeps {
  service: SendService
}

export function createOutboundSendHandlers(deps: OutboundSendHandlerDeps): IpcHandlerMap {
  return {
    'outbound.send': async (input): Promise<{ status: OutboundStatus }> => {
      const { id } = input as OutboundSendInput
      const result = await deps.service.send(id)
      return { status: result.status }
    },
  }
}
