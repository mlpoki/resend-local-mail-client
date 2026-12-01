import type { OutboundDraftInput } from '../../shared/schemas/outbound'
import type { OutboundDraftResult } from '../../shared/schemas/outbound-types'
import type { OutboundDraftService } from '../core/outbound'
import type { IpcHandlerMap } from './registry'

export interface OutboundDraftHandlerDeps {
  service: OutboundDraftService
}

export function createOutboundDraftHandlers(deps: OutboundDraftHandlerDeps): IpcHandlerMap {
  return {
    'outbound.draft': (input): Promise<OutboundDraftResult> =>
      deps.service.saveDraft(input as OutboundDraftInput),
  }
}
