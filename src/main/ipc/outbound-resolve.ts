import type { OutboundResolveUnknownInput } from '../../shared/schemas/outbound'
import type { ResolveUnknownService } from '../core/resolve-unknown'
import type { IpcHandlerMap } from './registry'

export interface OutboundResolveHandlerDeps {
  service: ResolveUnknownService
}

export function createOutboundResolveHandlers(deps: OutboundResolveHandlerDeps): IpcHandlerMap {
  return {
    'outbound.resolveUnknown': async (input): Promise<void> => {
      await deps.service.resolve(input as OutboundResolveUnknownInput)
    },
  }
}
