import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createReplyService, extractBareEmail, extractRootDomain, formatReplySubject } from '../../src/main/core/reply'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { getReplySourceEmail } from '../../src/main/db/mail-detail.query'
import type { MailDatabase } from '../../src/main/db'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

const NOW = () => new Date('2026-12-01T08:00:00.000Z')

interface SeedEmailInput {
  id: string
  fromAddress?: string
  subject?: string
  messageId?: string | null
  inReplyTo?: string | null
  headers?: Record<string, string> | null
  to?: string[]
  cc?: string[]
  bcc?: string[]
}

function seedReceivedEmail(database: MailDatabase, input: SeedEmailInput): void {
  database
    .prepare(
      `INSERT INTO received_emails
        (id, resend_email_id, thread_id, from_address, subject, text_body, html_body, search_text,
         headers_json, message_id, in_reply_to, received_at, sync_status, created_at)
       VALUES (?, ?, ?, ?, ?, '', NULL, '', ?, ?, ?, ?, 'complete', ?)`,
    )
    .run(
      input.id,
      `re_${input.id}`,
      `thread_${input.id}`,
      input.fromAddress ?? 'Sender <sender@remote.test>',
      input.subject ?? 'Hello',
      input.headers === undefined || input.headers === null ? null : JSON.stringify(input.headers),
      input.messageId ?? null,
      input.inReplyTo ?? null,
      NOW().toISOString(),
      NOW().toISOString(),
    )

  const insertRecipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )
  for (const addr of input.to ?? []) insertRecipient.run(input.id, addr, 'to')
  for (const addr of input.cc ?? []) insertRecipient.run(input.id, addr, 'cc')
  for (const addr of input.bcc ?? []) insertRecipient.run(input.id, addr, 'bcc')
}

function setup() {
  const database = freshDatabase('reply-')
  const domains = createDomainRepository({ database, now: NOW })
  const identities = createIdentityRepository({ database, now: NOW })
  const service = createReplyService({
    readEmail: (emailId) => getReplySourceEmail(database, emailId),
    domains,
    identities,
  })
  return { database, domains, identities, service }
}

describe('reply.prepare helpers', () => {
  it('extracts root domains including two-level public suffixes', () => {
    expect(extractRootDomain('mail.example.com')).toBe('example.com')
    expect(extractRootDomain('EXAMPLE.COM')).toBe('example.com')
    expect(extractRootDomain('sub.dept.example.co.uk')).toBe('example.co.uk')
    expect(extractRootDomain('mail.corp.com.cn')).toBe('corp.com.cn')
    expect(extractRootDomain('dept.univ.edu.cn')).toBe('univ.edu.cn')
    expect(extractRootDomain('localhost')).toBe('localhost')
  })

  it('extracts bare email address from display-name headers', () => {
    expect(extractBareEmail('Ada Lovelace <Ada@Example.Test>')).toBe('ada@example.test')
    expect(extractBareEmail('plain@example.test')).toBe('plain@example.test')
    expect(extractBareEmail('  ')).toBeNull()
  })

  it('formats reply subjects without duplicating Re:', () => {
    expect(formatReplySubject('Quarterly invoice')).toBe('Re: Quarterly invoice')
    expect(formatReplySubject('Re: Quarterly invoice')).toBe('Re: Quarterly invoice')
    expect(formatReplySubject('re: already replied')).toBe('re: already replied')
    expect(formatReplySubject('  ')).toBe('Re: ')
  })
})

describe('createReplyService (C-05)', () => {
  it('tier 1 (exact): uses matching recipient identity when its domain can send and is verified', () => {
    const { database, domains, identities, service } = setup()
    const sendDomain = domains.upsert({
      resendDomainId: 'rd-send',
      name: 'mail.example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })
    identities.insert({
      emailAddress: 'default@other.com',
      domainId: domains.upsert({
        resendDomainId: 'rd-other',
        name: 'other.com',
        status: 'verified',
        region: 'us-east-1',
        createdAt: NOW().toISOString(),
        canSend: true,
        canReceive: false,
        records: null,
      }).id,
      displayName: 'Default',
      replyTo: null,
      isDefault: true,
    })
    identities.insert({
      emailAddress: 'support@mail.example.com',
      domainId: sendDomain.id,
      displayName: 'Support',
      replyTo: null,
      isDefault: false,
    })

    seedReceivedEmail(database, {
      id: 'm-1',
      fromAddress: 'Alice <alice@client.test>',
      subject: 'Question',
      messageId: 'msg-1@client.test',
      headers: { 'message-id': '<msg-1@client.test>' },
      to: ['Support@mail.example.com'],
    })

    const result = service.prepare('m-1')
    expect(result).toEqual({
      from: 'support@mail.example.com',
      fromSendable: true,
      fallbackTier: 'exact',
      fallbackReason: null,
      matchedRecipient: 'support@mail.example.com',
      to: ['alice@client.test'],
      subject: 'Re: Question',
      inReplyTo: '<msg-1@client.test>',
      references: ['<msg-1@client.test>'],
      threadUncertain: false,
      threadUncertainReason: null,
    })
  })

  it('tier 1 (exact): allows catch-all recipient address directly when domain can send and is verified', () => {
    const { database, domains, service } = setup()
    domains.upsert({
      resendDomainId: 'rd-send',
      name: 'catch.example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })

    seedReceivedEmail(database, {
      id: 'm-catch',
      fromAddress: 'bob@client.test',
      messageId: '<m-catch@client.test>',
      to: ['shop-123@catch.example.com'],
    })

    const result = service.prepare('m-catch')
    expect(result.from).toBe('shop-123@catch.example.com')
    expect(result.fallbackTier).toBe('exact')
    expect(result.fallbackReason).toBeNull()
    expect(result.matchedRecipient).toBe('shop-123@catch.example.com')
  })

  it('tier 2 (same_root_domain): falls back to same root domain usable identity with actual addresses in fallbackReason', () => {
    const { database, domains, identities, service } = setup()
    domains.upsert({
      resendDomainId: 'rd-recv-sub',
      name: 'ml.example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: false,
      canReceive: true,
      records: null,
    })
    const rootDomain = domains.upsert({
      resendDomainId: 'rd-root',
      name: 'example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: false,
      records: null,
    })
    const otherDomain = domains.upsert({
      resendDomainId: 'rd-other',
      name: 'fallback.org',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: false,
      records: null,
    })
    identities.insert({
      emailAddress: 'me@fallback.org',
      domainId: otherDomain.id,
      displayName: 'Default',
      replyTo: null,
      isDefault: true,
    })
    identities.insert({
      emailAddress: 'hi@example.com',
      domainId: rootDomain.id,
      displayName: 'Root',
      replyTo: null,
      isDefault: false,
    })

    seedReceivedEmail(database, {
      id: 'm-2',
      messageId: '<m-2@remote.test>',
      to: ['inbox@ml.example.com'],
    })

    const result = service.prepare('m-2')
    expect(result.from).toBe('hi@example.com')
    expect(result.fallbackTier).toBe('same_root_domain')
    expect(result.matchedRecipient).toBe('inbox@ml.example.com')
    expect(result.fallbackReason).toContain('inbox@ml.example.com')
    expect(result.fallbackReason).toContain('hi@example.com')
  })

  it('tier 3 (default): falls back to default identity when neither exact nor root domain is sendable', () => {
    const { database, domains, identities, service } = setup()
    domains.upsert({
      resendDomainId: 'rd-recv-only',
      name: 'inbound-only.net',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: false,
      canReceive: true,
      records: null,
    })
    const defaultDomain = domains.upsert({
      resendDomainId: 'rd-default',
      name: 'mybrand.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: false,
      records: null,
    })
    identities.insert({
      emailAddress: 'main@mybrand.com',
      domainId: defaultDomain.id,
      displayName: 'Main',
      replyTo: null,
      isDefault: true,
    })

    seedReceivedEmail(database, {
      id: 'm-3',
      messageId: '<m-3@remote.test>',
      to: ['news@inbound-only.net'],
    })

    const result = service.prepare('m-3')
    expect(result.from).toBe('main@mybrand.com')
    expect(result.fallbackTier).toBe('default')
    expect(result.matchedRecipient).toBe('news@inbound-only.net')
    expect(result.fallbackReason).toContain('main@mybrand.com')
    expect(result.fallbackReason).toContain('news@inbound-only.net')
  })

  it('returns none tier when no usable or default identity exists', () => {
    const { database, service } = setup()
    seedReceivedEmail(database, {
      id: 'm-none',
      messageId: '<m-none@remote.test>',
      to: ['user@unknown-domain.test'],
    })

    const result = service.prepare('m-none')
    expect(result.from).toBeNull()
    expect(result.fallbackTier).toBe('none')
    expect(result.fallbackReason).not.toBeNull()
  })

  it('appends original message_id to existing References without duplicates and prefers Reply-To header', () => {
    const { database, domains, identities, service } = setup()
    const d = domains.upsert({
      resendDomainId: 'rd-1',
      name: 'example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })
    identities.insert({
      emailAddress: 'alice@example.com',
      domainId: d.id,
      displayName: null,
      replyTo: null,
      isDefault: true,
    })

    seedReceivedEmail(database, {
      id: 'm-refs',
      fromAddress: 'noreply@sender.test',
      subject: 'Re: Thread topic',
      messageId: 'm2@sender.test',
      headers: {
        'message-id': '<m2@sender.test>',
        references: '<root@sender.test> <m1@sender.test> <root@sender.test>',
        'reply-to': 'Support Desk <help@sender.test>',
      },
      to: ['alice@example.com'],
    })

    const result = service.prepare('m-refs')
    expect(result.to).toEqual(['help@sender.test'])
    expect(result.subject).toBe('Re: Thread topic')
    expect(result.inReplyTo).toBe('<m2@sender.test>')
    expect(result.references).toEqual([
      '<root@sender.test>',
      '<m1@sender.test>',
      '<m2@sender.test>',
    ])
    expect(result.threadUncertain).toBe(false)
    expect(result.threadUncertainReason).toBeNull()
  })

  it('leaves In-Reply-To and References empty and flags uncertain thread when message_id is absent', () => {
    const { database, domains, identities, service } = setup()
    const d = domains.upsert({
      resendDomainId: 'rd-1',
      name: 'example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })
    identities.insert({
      emailAddress: 'alice@example.com',
      domainId: d.id,
      displayName: null,
      replyTo: null,
      isDefault: true,
    })

    seedReceivedEmail(database, {
      id: 'm-no-id',
      fromAddress: 'sender@client.test',
      messageId: null,
      headers: { references: '<orphan@client.test>' },
      to: ['alice@example.com'],
    })

    const result = service.prepare('m-no-id')
    expect(result.inReplyTo).toBeNull()
    expect(result.references).toEqual([])
    expect(result.threadUncertain).toBe(true)
    expect(result.threadUncertainReason).toContain('线程关系不确定')
  })

  it('throws RECEIVE_FAILED when the email does not exist', () => {
    const { service } = setup()
    expect(() => service.prepare('missing-id')).toThrowError(AppErrorException)
    try {
      service.prepare('missing-id')
    } catch (error) {
      expect((error as AppErrorException).code).toBe('RECEIVE_FAILED')
    }
  })

  it('normalizes message-id with trailing comments without double angle brackets', () => {
    const { database, domains, identities, service } = setup()
    const d = domains.upsert({
      resendDomainId: 'rd-comment',
      name: 'example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: NOW().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })
    identities.insert({
      emailAddress: 'alice@example.com',
      domainId: d.id,
      displayName: null,
      replyTo: null,
      isDefault: true,
    })

    seedReceivedEmail(database, {
      id: 'm-comment',
      headers: { 'message-id': '<id@remote.test> (generated)' },
      to: ['alice@example.com'],
    })

    const result = service.prepare('m-comment')
    expect(result.inReplyTo).toBe('<id@remote.test>')
    expect(result.references).toEqual(['<id@remote.test>'])
  })
})
