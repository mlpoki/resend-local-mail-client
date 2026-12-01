import { z } from 'zod'
import { AppErrorException } from '../../shared/errors'
import type { OutboundDraftInput } from '../../shared/schemas/outbound'
import type { OutboundDraftResult } from '../../shared/schemas/outbound-types'
import { normaliseAddress, type IdentityRepository } from '../db/identities.repo'
import type { OutboundRepository } from '../db/outbound.repo'
import { auditAction, type AuditWarnLogger, type AuditWriter } from './audit'

export interface OutboundDraftServiceDeps {
  repository: OutboundRepository
  identities: Pick<IdentityRepository, 'findByAddress'>
  audit?: AuditWriter | undefined
  logger?: AuditWarnLogger | undefined
}

export interface OutboundDraftService {
  saveDraft(input: OutboundDraftInput): Promise<OutboundDraftResult>
}

const emailFormat = z.email()

function normaliseEmailList(raw: readonly string[] | undefined, fieldLabel: string): string[] {
  if (raw === undefined || raw.length === 0) return []
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const address = normaliseAddress(item)
    if (address.length === 0) continue
    if (!emailFormat.safeParse(address).success) {
      throw new AppErrorException('INVALID_EMAIL', `${fieldLabel}格式不对：${item}`)
    }
    if (!seen.has(address)) {
      seen.add(address)
      cleaned.push(address)
    }
  }
  return cleaned
}

export function createOutboundDraftService(
  deps: OutboundDraftServiceDeps,
): OutboundDraftService {
  const { repository, identities, audit, logger } = deps

  return {
    async saveDraft(input) {
      const fromAddress = normaliseAddress(input.from)
      if (!emailFormat.safeParse(fromAddress).success) {
        throw new AppErrorException('INVALID_EMAIL', '发件人地址格式不对。')
      }

      const to = normaliseEmailList(input.to, '收件人地址')
      if (to.length === 0) {
        throw new AppErrorException('INVALID_ARGUMENT', '请至少填写一个收件人。')
      }
      const cc = normaliseEmailList(input.cc, '抄送地址')
      const bcc = normaliseEmailList(input.bcc, '密送地址')

      const identity = identities.findByAddress(fromAddress)
      const references = (input.references ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      const inReplyTo =
        input.inReplyTo !== undefined && input.inReplyTo.trim().length > 0
          ? input.inReplyTo.trim()
          : null

      let saved: { id: string }
      try {
        saved = repository.saveDraft({
          id: input.id,
          fromAddress,
          fromDisplayName: identity?.displayName ?? null,
          replyTo: identity?.replyTo ?? null,
          to,
          cc,
          bcc,
          subject: input.subject,
          htmlBody: input.html ?? null,
          textBody: input.text ?? null,
          inReplyTo,
          references,
        })
      } catch (error) {
        auditAction(audit, logger, {
          action: 'outbound.draft',
          actor: 'user',
          ...(input.id !== undefined ? { target: input.id } : {}),
          result: 'failed',
        })
        if (error instanceof AppErrorException) throw error
        throw new AppErrorException('DATABASE_ERROR', '保存草稿失败，请重试。')
      }

      auditAction(audit, logger, {
        action: 'outbound.draft',
        actor: 'user',
        target: saved.id,
        result: 'ok',
      })
      return saved
    },
  }
}
