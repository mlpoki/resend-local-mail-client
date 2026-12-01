import { AppErrorException } from '../../shared/errors'
import type { OutboundResolveUnknownInput } from '../../shared/schemas/outbound'
import type { OutboundResolveResult } from '../../shared/schemas/outbound-types'
import type { OutboundRepository } from '../db/outbound.repo'
import { auditAction, type AuditWarnLogger, type AuditWriter } from './audit'
import type { SendService } from './send'

export interface ResolveUnknownServiceDeps {
  repository: OutboundRepository
  sendService: SendService
  audit?: AuditWriter | undefined
  logger?: AuditWarnLogger | undefined
  now?: () => Date
}

export interface ResolveUnknownService {
  resolve(input: OutboundResolveUnknownInput): Promise<OutboundResolveResult>
}

export function createResolveUnknownService(
  deps: ResolveUnknownServiceDeps,
): ResolveUnknownService {
  const { repository, sendService, audit, logger } = deps
  const now = deps.now ?? (() => new Date())

  return {
    async resolve(input) {
      if (input.confirmed !== true) {
        throw new AppErrorException('INVALID_ARGUMENT', '处置未知状态的发送记录需要显式确认。')
      }

      const existing = repository.findById(input.id)
      if (existing === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '找不到对应的发送记录。')
      }
      if (existing.status !== 'unknown') {
        throw new AppErrorException('INVALID_ARGUMENT', '只有状态未知的发送记录才允许人工处置。')
      }

      if (input.decision === 'accept') {
        const updated = repository.markManualAccepted(input.id, {
          acceptedAt: now().toISOString(),
        })
        if (!updated) {
          throw new AppErrorException('INVALID_ARGUMENT', '该发送记录状态已变更，请刷新后重试。')
        }
        auditAction(audit, logger, {
          action: 'outbound.resolveUnknown.accept',
          actor: 'user',
          target: input.id,
          result: 'ok',
        })
        return {
          id: input.id,
          status: 'accepted',
        }
      }

      // `resend`: clone into a brand-new draft with a fresh idempotency key;
      // the original record stays `unknown` as an audit trail (ADR-0004 / C-07).
      const newId = repository.cloneForResend(input.id)
      auditAction(audit, logger, {
        action: 'outbound.resolveUnknown.resend',
        actor: 'user',
        target: `${input.id}->${newId}`,
        result: 'ok',
      })

      const outcome = await sendService.send(newId)
      return {
        id: newId,
        status: outcome.status,
        sourceId: input.id,
      }
    },
  }
}
