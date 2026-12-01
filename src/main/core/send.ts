import { AppErrorException } from '../../shared/errors'
import type { OutboundEmail, OutboundSendResult } from '../../shared/schemas/outbound-types'
import type { DomainRepository } from '../db/domains.repo'
import type { OutboundRepository } from '../db/outbound.repo'
import { mapSendFailure, type SendProviderError } from '../resend/errors'
import type { OutboundProvider, SendEmailRequest } from '../resend/provider'
import { auditAction, type AuditWarnLogger, type AuditWriter } from './audit'

const MAX_PRE_REACH_RETRIES = 3
const RETRY_BACKOFF_MS = [500, 1500, 3500] as const

export interface SendServiceDeps {
  repository: OutboundRepository
  domains: Pick<DomainRepository, 'findByName'>
  provider: () => Promise<OutboundProvider> | OutboundProvider
  audit?: AuditWriter | undefined
  logger?: AuditWarnLogger | undefined
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

export interface SendService {
  send(id: string): Promise<OutboundSendResult>
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatFromHeader(address: string, displayName: string | null): string {
  if (displayName === null || displayName.trim().length === 0) return address
  const safeName = displayName.replaceAll('"', '\\"').trim()
  return /[",<>]/.test(displayName) ? `"${safeName}" <${address}>` : `${safeName} <${address}>`
}

function buildSendHeaders(draft: OutboundEmail): Record<string, string> | undefined {
  const headers: Record<string, string> = {}
  if (draft.inReplyTo !== null && draft.inReplyTo.length > 0) {
    headers['In-Reply-To'] = draft.inReplyTo
  }
  if (draft.references.length > 0) {
    headers['References'] = draft.references.join(' ')
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

function buildSendRequest(draft: OutboundEmail): SendEmailRequest {
  const headers = buildSendHeaders(draft)
  return {
    from: formatFromHeader(draft.fromAddress, draft.fromDisplayName),
    to: draft.to,
    ...(draft.cc.length > 0 ? { cc: draft.cc } : {}),
    ...(draft.bcc.length > 0 ? { bcc: draft.bcc } : {}),
    ...(draft.replyTo !== null ? { replyTo: draft.replyTo } : {}),
    subject: draft.subject,
    ...(draft.textBody !== null ? { text: draft.textBody } : {}),
    ...(draft.htmlBody !== null ? { html: draft.htmlBody } : {}),
    ...(headers !== undefined ? { headers } : {}),
    idempotencyKey: draft.idempotencyKey,
  }
}

export function createSendService(deps: SendServiceDeps): SendService {
  const { repository, domains, provider, audit, logger } = deps
  const now = deps.now ?? (() => new Date())
  const sleep = deps.sleep ?? defaultSleep

  return {
    async send(id) {
      const existing = repository.findById(id)
      if (existing === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '找不到要发送的邮件草稿。')
      }
      if (existing.status !== 'draft') {
        throw new AppErrorException('INVALID_ARGUMENT', '只有草稿状态的邮件才能发起发送。')
      }
      if (existing.to.length === 0) {
        throw new AppErrorException('INVALID_ARGUMENT', '请至少填写一个收件人。')
      }

      const atIndex = existing.fromAddress.lastIndexOf('@')
      const domainName = atIndex >= 0 ? existing.fromAddress.slice(atIndex + 1).toLowerCase() : ''
      const domain = domains.findByName(domainName)
      if (domain === null || !domain.canSend || domain.status !== 'verified') {
        auditAction(audit, logger, {
          action: 'outbound.send',
          actor: 'user',
          target: id,
          result: 'failed',
        })
        throw new AppErrorException(
          'DOMAIN_NOT_VERIFIED',
          `发件域名 ${domainName || existing.fromAddress} 尚未验证通过或未开启发信能力。`,
        )
      }

      const claimed = repository.claimForSending(id)
      if (claimed === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '这封邮件正在发送或已处理，请勿重复提交。')
      }

      const request = buildSendRequest(claimed)
      let lastFailure: SendProviderError | null = null

      for (let attempt = 0; attempt <= MAX_PRE_REACH_RETRIES; attempt += 1) {
        try {
          const client = await provider()
          const response = await client.sendEmail(request)
          repository.markAccepted(id, {
            resendEmailId: response.resendEmailId,
            acceptedAt: now().toISOString(),
          })
          auditAction(audit, logger, {
            action: 'outbound.send',
            actor: 'user',
            target: id,
            result: 'ok',
          })
          return {
            status: 'accepted',
            resendEmailId: response.resendEmailId,
            errorCode: null,
            errorMessage: null,
          }
        } catch (error) {
          const mapped = mapSendFailure(error)
          lastFailure = mapped

          if (mapped.disposition === 'retryable_before_reach' && attempt < MAX_PRE_REACH_RETRIES) {
            const delayMs = RETRY_BACKOFF_MS[attempt] ?? 3500
            await sleep(delayMs)
            continue
          }
          break
        }
      }

      const failure = lastFailure ?? mapSendFailure(new Error('Unknown send error'))
      if (failure.disposition === 'unknown') {
        repository.markUnknown(id, {
          errorCode: failure.code,
          errorMessage: failure.message,
        })
        auditAction(audit, logger, {
          action: 'outbound.send',
          actor: 'user',
          target: id,
          result: 'failed',
        })
        return {
          status: 'unknown',
          resendEmailId: null,
          errorCode: failure.code,
          errorMessage: failure.message,
        }
      }

      repository.markFailed(id, {
        errorCode: failure.code,
        errorMessage: failure.message,
      })
      auditAction(audit, logger, {
        action: 'outbound.send',
        actor: 'user',
        target: id,
        result: 'failed',
      })
      return {
        status: 'failed',
        resendEmailId: null,
        errorCode: failure.code,
        errorMessage: failure.message,
      }
    },
  }
}
