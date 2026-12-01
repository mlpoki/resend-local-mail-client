import { z } from 'zod'
import { AppErrorException } from '../../shared/errors'
import type { ReplyPrepareResult } from '../../shared/schemas/reply-types'
import type { DomainRepository } from '../db/domains.repo'
import { normaliseAddress, type IdentityRepository } from '../db/identities.repo'
import type { ReplySourceEmail } from '../db/mail-detail.query'
import { bareMessageId, headerValue, parseMessageIdList } from './threading'

export interface ReplyServiceDeps {
  readEmail: (emailId: string) => ReplySourceEmail | null
  domains: Pick<DomainRepository, 'list'>
  identities: Pick<IdentityRepository, 'list'>
}

export interface ReplyService {
  prepare(emailId: string): ReplyPrepareResult
}

const TWO_LEVEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.hk',
  'org.hk',
  'edu.hk',
  'co.jp',
  'or.jp',
  'ne.jp',
  'com.au',
  'edu.au',
  'co.nz',
  'com.tw',
  'edu.tw',
  'com.sg',
  'co.kr',
])

const emailFormat = z.email()

export function extractRootDomain(domainName: string): string {
  const clean = domainName.trim().toLowerCase().replace(/\.+$/, '')
  if (clean.length === 0) return ''
  const parts = clean.split('.').filter((part) => part.length > 0)
  if (parts.length <= 2) return parts.join('.')
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (TWO_LEVEL_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return parts.slice(-2).join('.')
}

export function extractBareEmail(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const bracketed = trimmed.match(/<([^<>]+)>/g)
  if (bracketed !== null && bracketed.length > 0) {
    for (const token of bracketed) {
      const inner = normaliseAddress(token.slice(1, -1))
      if (emailFormat.safeParse(inner).success) return inner
    }
  }
  const direct = normaliseAddress(trimmed)
  return emailFormat.safeParse(direct).success ? direct : null
}

export function formatReplySubject(subject: string): string {
  const trimmed = subject.trim()
  if (trimmed.length === 0) return 'Re: '
  if (/^re:/i.test(trimmed)) return trimmed
  return `Re: ${trimmed}`
}

function domainOf(address: string): string {
  const atIndex = address.lastIndexOf('@')
  return atIndex >= 0 ? address.slice(atIndex + 1).toLowerCase() : ''
}

function parseReplyRecipients(headers: Record<string, string> | null, fromAddress: string): string[] {
  const replyToHeader = headerValue(headers, 'reply-to')
  const candidates: string[] = []
  if (replyToHeader !== null) {
    for (const part of replyToHeader.split(',')) {
      const email = extractBareEmail(part)
      if (email !== null && !candidates.includes(email)) candidates.push(email)
    }
  }
  if (candidates.length === 0) {
    const fallback = extractBareEmail(fromAddress)
    if (fallback !== null) candidates.push(fallback)
  }
  return candidates
}

function collectRecipients(rows: ReadonlyArray<{ address: string; kind: string }>): string[] {
  const order: Record<string, number> = { to: 0, cc: 1, bcc: 2 }
  const sorted = [...rows].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9))
  const seen = new Set<string>()
  const result: string[] = []
  for (const row of sorted) {
    const email = extractBareEmail(row.address)
    if (email !== null && !seen.has(email)) {
      seen.add(email)
      result.push(email)
    }
  }
  return result
}

function normalizeMessageIdToken(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const bracketed = raw.match(/<([^<>]+)>/)
  if (bracketed?.[1] !== undefined) {
    const inner = bareMessageId(bracketed[1])
    if (inner !== null) return inner
  }
  return bareMessageId(raw)
}

function formatBracketedId(bareId: string): string {
  const clean = normalizeMessageIdToken(bareId) ?? bareId
  return `<${clean}>`
}

export function createReplyService(deps: ReplyServiceDeps): ReplyService {
  const { readEmail, domains, identities } = deps

  return {
    prepare(emailId) {
      const email = readEmail(emailId)
      if (email === null) {
        throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${emailId}`)
      }

      const recipients = collectRecipients(email.recipients)
      const primaryRecipient = recipients[0] ?? null
      const allDomains = domains.list()
      const allIdentities = identities.list()

      const sendableDomains = new Set(
        allDomains
          .filter((domain) => domain.canSend && domain.status === 'verified')
          .map((domain) => domain.name.toLowerCase()),
      )

      const usableIdentityByAddress = new Map(
        allIdentities
          .filter((identity) => identity.usableForFrom)
          .map((identity) => [identity.emailAddress, identity]),
      )

      let from: string | null = null
      let fromSendable = false
      let fallbackTier: ReplyPrepareResult['fallbackTier'] = 'none'
      let fallbackReason: string | null = null
      let matchedRecipient: string | null = primaryRecipient

      // Tier 1: exact recipient address whose domain can send and is verified.
      for (const addr of recipients) {
        const matchedIdentity = usableIdentityByAddress.get(addr)
        if (matchedIdentity !== undefined || sendableDomains.has(domainOf(addr))) {
          from = addr
          fromSendable = true
          fallbackTier = 'exact'
          matchedRecipient = addr
          fallbackReason = null
          break
        }
      }

      // Tier 2: same root domain usable sender identity.
      if (fallbackTier === 'none') {
        for (const addr of recipients) {
          const root = extractRootDomain(domainOf(addr))
          if (root.length === 0) continue
          const sameRootIdentity = allIdentities.find(
            (identity) =>
              identity.usableForFrom && extractRootDomain(identity.domainName) === root,
          )
          if (sameRootIdentity !== undefined) {
            from = sameRootIdentity.emailAddress
            fromSendable = true
            fallbackTier = 'same_root_domain'
            matchedRecipient = addr
            fallbackReason = `原收件地址 ${addr} 所在域名不可发信，已回退到同根域发件身份 ${sameRootIdentity.emailAddress}。`
            break
          }
        }
      }

      // Tier 3: default sender identity.
      if (fallbackTier === 'none') {
        const defaultIdentity = allIdentities.find((identity) => identity.isDefault) ?? null
        if (defaultIdentity !== null) {
          from = defaultIdentity.emailAddress
          fromSendable = defaultIdentity.usableForFrom
          fallbackTier = 'default'
          fallbackReason =
            primaryRecipient !== null
              ? `原收件地址 ${primaryRecipient} 无可用同域发件身份，已回退到默认发件身份 ${defaultIdentity.emailAddress}。`
              : `未匹配到原收件地址，已回退到默认发件身份 ${defaultIdentity.emailAddress}。`
        } else {
          fallbackTier = 'none'
          fromSendable = false
          fallbackReason =
            primaryRecipient !== null
              ? `原收件地址 ${primaryRecipient} 不可发信，且本地还没有配置默认发件身份，请先选择或登记可用发件身份。`
              : '本地还没有配置默认发件身份，请先选择或登记可用发件身份。'
        }
      }

      const originalMessageId =
        normalizeMessageIdToken(headerValue(email.headers, 'message-id')) ??
        normalizeMessageIdToken(email.messageId)

      let inReplyTo: string | null = null
      let references: string[] = []
      let threadUncertain = false
      let threadUncertainReason: string | null = null

      if (originalMessageId === null) {
        threadUncertain = true
        threadUncertainReason = '原邮件缺少 Message-ID，回复将作为独立邮件发送，线程关系不确定。'
      } else {
        inReplyTo = formatBracketedId(originalMessageId)
        const rawRefs = parseMessageIdList(headerValue(email.headers, 'references'))
        const seenRefs = new Set<string>()
        for (const ref of rawRefs) {
          const cleanRef = normalizeMessageIdToken(ref)
          if (cleanRef !== null && !seenRefs.has(cleanRef)) {
            seenRefs.add(cleanRef)
            references.push(formatBracketedId(cleanRef))
          }
        }
        if (!seenRefs.has(originalMessageId)) {
          references.push(formatBracketedId(originalMessageId))
        }
      }

      return {
        from,
        fromSendable,
        fallbackTier,
        fallbackReason,
        matchedRecipient,
        to: parseReplyRecipients(email.headers, email.fromAddress),
        subject: formatReplySubject(email.subject),
        inReplyTo,
        references,
        threadUncertain,
        threadUncertainReason,
      }
    },
  }
}
