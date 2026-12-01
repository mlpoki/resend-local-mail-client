import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createAuditWriter } from '../../src/main/core/audit'
import { createOutboundDraftService } from '../../src/main/core/outbound'
import { createResolveUnknownService } from '../../src/main/core/resolve-unknown'
import { createSendService } from '../../src/main/core/send'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { createOutboundRepository } from '../../src/main/db/outbound.repo'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

const NOW = () => new Date('2026-12-01T10:00:00.000Z')

function setupResolveEnv(sendOutcomes: Array<{ id: string } | { error: unknown }>) {
  const database = freshDatabase('mail-resolve-')
  const domains = createDomainRepository({ database, now: NOW })
  const domain = domains.upsert({
    resendDomainId: 'rd-res-1',
    name: 'example.com',
    status: 'verified',
    region: 'us-east-1',
    createdAt: NOW().toISOString(),
    canSend: true,
    canReceive: true,
    records: null,
  })
  const identities = createIdentityRepository({ database, now: NOW })
  identities.insert({
    emailAddress: 'alice@example.com',
    domainId: domain.id,
    displayName: 'Alice',
    replyTo: null,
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
  const draftService = createOutboundDraftService({ repository, identities, audit })
  const provider = createFakeProvider({ sendOutcomes })
  const sendService = createSendService({
    repository,
    domains,
    provider: () => provider,
    audit,
    now: NOW,
    sleep: async () => {},
  })
  const resolveService = createResolveUnknownService({
    repository,
    sendService,
    audit,
    now: NOW,
  })

  return { database, repository, draftService, sendService, resolveService }
}

describe('resolve unknown outbound records (C-07)', () => {
  it('resends by creating a new record with a new idempotency key while keeping the old record unknown', async () => {
    const { repository, draftService, sendService, resolveService } = setupResolveEnv([
      { error: { statusCode: 500, name: 'internal_server_error', message: 'Timeout upstream' } },
      { id: 're_resent_002' },
    ])

    const { id: originalId } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Retry me',
      text: 'Body text',
    })
    const firstAttempt = await sendService.send(originalId)
    expect(firstAttempt.status).toBe('unknown')

    const resolved = await resolveService.resolve({
      id: originalId,
      decision: 'resend',
      confirmed: true,
    })

    expect(resolved.id).not.toBe(originalId)
    expect(resolved.sourceId).toBe(originalId)
    expect(resolved.status).toBe('accepted')

    const oldRow = repository.findById(originalId)
    const newRow = repository.findById(resolved.id)
    expect(oldRow?.status).toBe('unknown')
    expect(newRow?.status).toBe('accepted')
    expect(newRow?.resendEmailId).toBe('re_resent_002')
    expect(newRow?.idempotencyKey).not.toBe(oldRow?.idempotencyKey)
    expect(newRow?.to).toEqual(['bob@example.com'])
    expect(newRow?.cc).toEqual(['carol@example.com'])
  })

  it('marks manual accepted with NULL resend_email_id and error_code=MANUAL_ACCEPTED', async () => {
    const { database, repository, draftService, sendService, resolveService } = setupResolveEnv([
      { error: { statusCode: 502, name: 'internal_server_error', message: 'Bad Gateway' } },
      { id: 're_real_001' },
    ])

    const { id: unknownId } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Manual confirm',
      text: 'Body',
    })
    await sendService.send(unknownId)

    const { id: realId } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Real accept',
      text: 'Body',
    })
    await sendService.send(realId)

    const result = await resolveService.resolve({
      id: unknownId,
      decision: 'accept',
      confirmed: true,
    })
    expect(result).toEqual({ id: unknownId, status: 'accepted' })

    const manualRow = repository.findById(unknownId)
    expect(manualRow).toMatchObject({
      status: 'accepted',
      resendEmailId: null,
      errorCode: 'MANUAL_ACCEPTED',
      acceptedAt: NOW().toISOString(),
    })

    const manualSelected = database
      .prepare(`SELECT id FROM outbound_emails WHERE status = 'accepted' AND error_code = 'MANUAL_ACCEPTED'`)
      .all() as Array<{ id: string }>
    expect(manualSelected).toEqual([{ id: unknownId }])

    const pendingUnknown = database
      .prepare(`SELECT id FROM outbound_emails WHERE status = 'unknown'`)
      .all()
    expect(pendingUnknown).toEqual([])
  })

  it('rejects non-unknown records and unconfirmed requests', async () => {
    const { draftService, resolveService } = setupResolveEnv([])
    const { id: draftId } = await draftService.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'Still a draft',
    })

    await expect(
      resolveService.resolve({ id: draftId, decision: 'accept', confirmed: true }),
    ).rejects.toThrowError(AppErrorException)

    await expect(
      resolveService.resolve({
        id: draftId,
        decision: 'accept',
        confirmed: false as unknown as true,
      }),
    ).rejects.toThrowError(AppErrorException)
  })
})
