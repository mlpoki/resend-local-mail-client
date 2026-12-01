import { z } from 'zod'
import type { Domain } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import type { ReplyFallbackTier } from '../../shared/schemas/reply-types'

const emailFormat = z.email()

export interface ParsedRecipients {
  valid: string[]
  invalid: string[]
}

export function parseRecipientInput(raw: string): ParsedRecipients {
  const tokens = raw
    .split(/[\s,;，；]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)

  const valid: string[] = []
  const invalid: string[] = []
  const seenValid = new Set<string>()
  const seenInvalid = new Set<string>()

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (emailFormat.safeParse(lower).success) {
      if (!seenValid.has(lower)) {
        seenValid.add(lower)
        valid.push(lower)
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token)
      invalid.push(token)
    }
  }

  return { valid, invalid }
}

export interface FromCapability {
  canSend: boolean
  reason: string | null
}

function domainOf(address: string): string {
  const atIndex = address.lastIndexOf('@')
  return atIndex >= 0 ? address.slice(atIndex + 1).toLowerCase() : ''
}

export function evaluateFromCapability(
  fromAddress: string,
  identities: readonly SenderIdentity[],
  domains: readonly Domain[],
): FromCapability {
  const address = fromAddress.trim().toLowerCase()
  if (address.length === 0) {
    return { canSend: false, reason: '请先选择或配置可用的发件身份。' }
  }

  const domainName = domainOf(address)
  const matchedDomain = domains.find((domain) => domain.name.toLowerCase() === domainName)
  if (matchedDomain !== undefined) {
    if (matchedDomain.canSend && matchedDomain.status === 'verified') {
      return { canSend: true, reason: null }
    }
    return {
      canSend: false,
      reason: `发件域名 ${matchedDomain.name} 当前不可发信（状态：${matchedDomain.status}，发信能力：${matchedDomain.canSend ? '已开启' : '未开启'}）。`,
    }
  }

  const matchedIdentity = identities.find((identity) => identity.emailAddress === address)
  if (matchedIdentity !== undefined) {
    if (matchedIdentity.usableForFrom) {
      return { canSend: true, reason: null }
    }
    return {
      canSend: false,
      reason: `发件域名 ${matchedIdentity.domainName} 当前不可发信（状态：${matchedIdentity.domainStatus}，发信能力：${matchedIdentity.canSend ? '已开启' : '未开启'}）。`,
    }
  }

  return {
    canSend: false,
    reason: `发件域名 ${domainName || address} 尚未添加到 Resend 域名列表，无法发信。`,
  }
}

export function formatFallbackSummary(
  tier: ReplyFallbackTier,
  from: string | null,
  matchedRecipient: string | null,
  fallbackReason: string | null,
): string {
  if (fallbackReason !== null && fallbackReason.trim().length > 0) {
    return fallbackReason
  }
  if (tier === 'exact' && from !== null) {
    return `将使用原收件地址 ${from} 回复（一级命中）。`
  }
  if (tier === 'same_root_domain' && from !== null) {
    return matchedRecipient !== null
      ? `原收件地址 ${matchedRecipient} 不可发信，已回退到同根域发件身份 ${from}。`
      : `已回退到同根域发件身份 ${from}。`
  }
  if (tier === 'default' && from !== null) {
    return matchedRecipient !== null
      ? `原收件地址 ${matchedRecipient} 无可用同域发件身份，已回退到默认发件身份 ${from}。`
      : `已回退到默认发件身份 ${from}。`
  }
  return '本地尚未配置可用的默认发件身份，请先选择或添加可发信的发件身份。'
}
