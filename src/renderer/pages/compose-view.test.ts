import { describe, expect, it } from 'vitest'
import type { Domain } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import {
  evaluateFromCapability,
  formatFallbackSummary,
  parseRecipientInput,
} from './compose-view'

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'dom-1',
    resendDomainId: 'rd-1',
    name: 'example.com',
    status: 'verified',
    rawStatus: 'verified',
    region: 'us-east-1',
    createdAt: '2026-12-01T00:00:00.000Z',
    canSend: true,
    canReceive: true,
    records: null,
    lastCheckedAt: null,
    ...overrides,
  }
}

function makeIdentity(overrides: Partial<SenderIdentity> = {}): SenderIdentity {
  return {
    id: 'id-1',
    domainId: 'dom-1',
    emailAddress: 'alice@example.com',
    displayName: 'Alice',
    replyTo: null,
    isDefault: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    domainName: 'example.com',
    domainStatus: 'verified',
    canSend: true,
    usableForFrom: true,
    ...overrides,
  }
}

describe('parseRecipientInput', () => {
  it('splits comma/semicolon/whitespace separated addresses, deduplicates, and separates invalid entries', () => {
    const parsed = parseRecipientInput('Alice@Example.com, bob@test.org；not-an-email\n alice@example.com  carol@demo.net')
    expect(parsed).toEqual({
      valid: ['alice@example.com', 'bob@test.org', 'carol@demo.net'],
      invalid: ['not-an-email'],
    })
  })

  it('returns empty lists for whitespace-only input', () => {
    expect(parseRecipientInput('  ,  ； \n ')).toEqual({ valid: [], invalid: [] })
  })
})

describe('evaluateFromCapability', () => {
  it('allows sendable verified identity or matching sendable domain', () => {
    expect(evaluateFromCapability('alice@example.com', [makeIdentity()], [])).toEqual({
      canSend: true,
      reason: null,
    })
    expect(evaluateFromCapability('catchall@example.com', [], [makeDomain()])).toEqual({
      canSend: true,
      reason: null,
    })
  })

  it('blocks when from is empty, domain is unverified, or canSend is false', () => {
    expect(evaluateFromCapability('', [], []).canSend).toBe(false)

    const unverified = evaluateFromCapability(
      'alice@example.com',
      [makeIdentity({ domainStatus: 'pending_dns', usableForFrom: false })],
      [makeDomain({ status: 'pending_dns' })],
    )
    expect(unverified.canSend).toBe(false)
    expect(unverified.reason).toContain('example.com')

    const receiveOnly = evaluateFromCapability(
      'catch@recv.example.com',
      [],
      [makeDomain({ name: 'recv.example.com', canSend: false })],
    )
    expect(receiveOnly.canSend).toBe(false)
    expect(receiveOnly.reason).toContain('recv.example.com')
  })
})

describe('formatFallbackSummary', () => {
  it('always includes the actual from address for every fallback tier', () => {
    expect(formatFallbackSummary('exact', 'a@send.test', 'a@send.test', null)).toContain('a@send.test')
    expect(
      formatFallbackSummary(
        'same_root_domain',
        'hi@example.com',
        'box@ml.example.com',
        '原收件地址 box@ml.example.com 所在域名不可发信，已回退到同根域发件身份 hi@example.com。',
      ),
    ).toContain('hi@example.com')
    expect(formatFallbackSummary('default', 'me@default.test', 'box@other.test', null)).toContain(
      'me@default.test',
    )
  })
})
