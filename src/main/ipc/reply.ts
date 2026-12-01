import type { ReplyPrepareInput } from '../../shared/schemas/reply'
import type { ReplyPrepareResult } from '../../shared/schemas/reply-types'
import type { ReplyService } from '../core/reply'
import type { IpcHandlerMap } from './registry'

export interface ReplyHandlerDeps {
  service: ReplyService
}

export function createReplyHandlers(deps: ReplyHandlerDeps): IpcHandlerMap {
  return {
    'reply.prepare': (input): ReplyPrepareResult =>
      deps.service.prepare((input as ReplyPrepareInput).emailId),
  }
}
