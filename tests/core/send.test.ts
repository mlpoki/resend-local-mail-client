import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createAuditWriter } from '../../src/main/core/audit'
import { createOutboundDraftService } from '../../src/main/core/outbound'
import { createSendService } from '../../src/main/core/send'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { createOutboundRepository } from '../../src/main/db/outbound.repo'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import type { SendEmailRequest } from '../../src/main/resend/provider'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

const NOW = () => new Date('2026-12-01T09:00:00.000Z')

function setupSendEnv(options: {
  domainCanSend?: boolean
  domainStatus?: string
  sendOutcomes?: Array<{ id: string } | { error: unknown }>
  stallMs?: number
  timeoutMs?: number
  onSend?: (req: SendEmailRequest) => void
} = {}) {
  const database = freshDatabase('mail-send-')
  const domains = createDomainRepository({ database, now: NOW })
  const domain = domains.upsert({
    resendDomainId: 'rd-send-1',
    name: 'example.com',
    status: options.domainStatus ?? 'verified',
    region: 'us-east-1',
    createdAt: NOW().toISOString(),
    canSend: options.domainCanSend ?? true,
    canReceive: true,
    records: null,
  })
  const identities = createIdentityRepository({ database, now: NOW })
  identities.insert({
    emailAddress: 'alice@example.com',
    domainId: domain.id,
    displayName: 'Alice Sender',
    replyTo: 'reply@example.com',
    isDefault: true,
  })

  let seq = 0
  const repository = createOutboundRepository({
    database,
    now: NOW,
    newId: () => {
      seq += 1
      return `out-${seq}`
    },
  })
  const audit = createAuditWriter({ database, now: NOW })
  const draftService = createOutboundDraftService({
    repository,
    identities,
    audit,
  })
  const provider = createFakeProvider({
    sendOutcomes: options.sendOutcomes,
    stallMs: options.stallMs,
    timeoutMs: options.timeoutMs,
    onSend: options.onSend,
  })
  const sleepCalls: number[] = []
  const sendService = createSendService({
    repository,
    domains,
    provider: () => provider,
    audit,
    now: NOW,
    sleep: async (ms) => {
      sleepCalls.push(ms)
    },
  })

  return { database, repository, draftService, sendService, sleepCalls }
}

describe('send execution state machine (C-04 & C-09)', () => {
  it('marks accepted with resend_email_id, accepted_at, and audit row without body/key', async () => {
    const sent: SendEmailRequest[] = []
    const { database, repository, draftService, sendService } = setupSendEnv({
      sendOutcomes: [{ id: 're_accepted_001' }],
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Welcome',
      text: 'Secret body content',
      html: '<p>Secret body content</p>',
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
    })

    const result = await sendService.send(id)
    expect(result).toEqual({
      status: 'accepted',
      resendEmailId: 're_accepted_001',
      errorCode: null,
      errorMessage: null,
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      from: 'Alice Sender <alice@example.com>',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      replyTo: 'reply@example.com',
      subject: 'Welcome',
      idempotencyKey: `send:${id}`,
      headers: {
        'In-Reply-To': '<parent@example.com>',
        References: '<root@example.com> <parent@example.com>',
      },
    })

    const row = repository.findById(id)
    expect(row).toMatchObject({
      status: 'accepted',
      resendEmailId: 're_accepted_001',
      acceptedAt: NOW().toISOString(),
      deliveredAt: null,
      errorCode: null,
    })

    const auditRows = database
      .prepare('SELECT action, actor, target, result FROM audit_logs WHERE action = ?')
      .all('outbound.send') as Array<{
      action: string
      actor: string
      target: string
      result: string
    }>
    expect(auditRows).toEqual([
      { action: 'outbound.send', actor: 'user', target: id, result: 'ok' },
    ])
    expect(JSON.stringify(auditRows)).not.toContain('Secret body content')
  })

  it('transitions to unknown on timeout without retrying (ADR-0004)', async () => {
    const sent: SendEmailRequest[] = []
    const { repository, draftService, sendService, sleepCalls } = setupSendEnv({
      stallMs: 500,
      timeoutMs: 20,
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Timeout mail',
      text: 'Body',
    })

    const result = await sendService.send(id)
    expect(result.status).toBe('unknown')
    expect(result.errorCode).toBe('NETWORK_ERROR')
    expect(sent).toHaveLength(1)
    expect(sleepCalls).toHaveLength(0)

    const stored = repository.findById(id)
    expect(stored?.status).toBe('unknown')
    expect(stored?.resendEmailId).toBeNull()
  })

  it('transitions to unknown on 5xx without retrying', async () => {
    const sent: SendEmailRequest[] = []
    const { repository, draftService, sendService, sleepCalls } = setupSendEnv({
      sendOutcomes: [{ error: { statusCode: 503, name: 'internal_server_error', message: 'Busy' } }],
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: '5xx mail',
      text: 'Body',
    })

    const result = await sendService.send(id)
    expect(result.status).toBe('unknown')
    expect(result.errorCode).toBe('UNKNOWN_ERROR')
    expect(sent).toHaveLength(1)
    expect(sleepCalls).toHaveLength(0)
    expect(repository.findById(id)?.status).toBe('unknown')
  })

  it('retries ECONNREFUSED 3 times and transitions to failed when all 4 attempts fail', async () => {
    const sent: SendEmailRequest[] = []
    const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const { repository, draftService, sendService, sleepCalls } = setupSendEnv({
      sendOutcomes: [
        { error: refused() },
        { error: refused() },
        { error: refused() },
        { error: refused() },
      ],
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Refused mail',
      text: 'Body',
    })

    const result = await sendService.send(id)
    expect(result.status).toBe('failed')
    expect(result.errorCode).toBe('NETWORK_ERROR')
    expect(sent).toHaveLength(4)
    expect(sleepCalls).toHaveLength(3)
    expect(repository.findById(id)?.status).toBe('failed')
  })

  it('returns DOMAIN_NOT_VERIFIED when domain cannot send and leaves draft untouched', async () => {
    const sent: SendEmailRequest[] = []
    const { repository, draftService, sendService } = setupSendEnv({
      domainCanSend: false,
      domainStatus: 'pending_dns',
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Unverified',
      text: 'Body',
    })

    let caught: unknown
    try {
      await sendService.send(id)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AppErrorException)
    expect((caught as AppErrorException).code).toBe('DOMAIN_NOT_VERIFIED')
    expect(sent).toHaveLength(0)
    expect(repository.findById(id)?.status).toBe('draft')
  })

  it('allows only one concurrent send for the same draft id', async () => {
    const sent: SendEmailRequest[] = []
    const { draftService, sendService } = setupSendEnv({
      stallMs: 40,
      sendOutcomes: [{ id: 're_once' }],
      onSend: (req) => sent.push(req),
    })

    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Race',
      text: 'Body',
    })

    const [first, second] = await Promise.allSettled([sendService.send(id), sendService.send(id)])
    const fulfilled = [first, second].filter((item) => item.status === 'fulfilled')
    const rejected = [first, second].filter((item) => item.status === 'rejected')

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(sent).toHaveLength(1)
    if (rejected[0]?.status === 'rejected') {
      expect(rejected[0].reason).toBeInstanceOf(AppErrorException)
      expect((rejected[0].reason as AppErrorException).code).toBe('INVALID_ARGUMENT')
    }
  })

  it('downgrades stale sending rows to unknown on startup', async () => {
    const { repository, draftService } = setupSendEnv()
    const { id } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Crash mid-flight',
      text: 'Body',
    })
    expect(repository.claimForSending(id)?.status).toBe('sending')

    const downgraded = repository.downgradeStaleSending()
    expect(downgraded).toEqual([id])
    expect(repository.findById(id)?.status).toBe('unknown')
  })
})
