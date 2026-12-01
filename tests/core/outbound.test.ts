import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createOutboundDraftService } from '../../src/main/core/outbound'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { createOutboundRepository } from '../../src/main/db/outbound.repo'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import type { AuditEntry } from '../../src/main/core/audit'
import type { MailDatabase } from '../../src/main/db'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

const NOW = () => new Date('2026-12-01T08:00:00.000Z')

function setup() {
  const database: MailDatabase = freshDatabase('mail-outbound-')
  const domains = createDomainRepository({ database, now: NOW })
  const domain = domains.upsert({
    resendDomainId: 'rd-1',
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
  const auditRows: AuditEntry[] = []
  const service = createOutboundDraftService({
    repository,
    identities,
    audit: { record: (entry) => auditRows.push(entry) },
  })
  return { database, repository, service, auditRows }
}

async function failureOf(run: () => unknown): Promise<AppErrorException> {
  try {
    await run()
  } catch (error) {
    if (error instanceof AppErrorException) return error
    throw error
  }
  throw new Error('Expected AppErrorException')
}

describe('outbound draft service & repository (C-03)', () => {
  it('saves a draft with send:<id> idempotency key and per-kind recipient rows', async () => {
    const { database, repository, service, auditRows } = setup()

    const result = await service.saveDraft({
      from: 'Alice@Example.com',
      to: ['Bob@Example.com', 'bob@example.com'],
      cc: ['carol@example.com'],
      bcc: ['dave@example.com'],
      subject: 'Project update',
      text: 'Hello plain',
      html: '<p>Hello html</p>',
      inReplyTo: '<msg-1@example.com>',
      references: ['<root@example.com>', '<msg-1@example.com>'],
    })

    expect(result).toEqual({ id: 'out-1' })

    const stored = repository.findById('out-1')
    expect(stored).toMatchObject({
      id: 'out-1',
      status: 'draft',
      idempotencyKey: 'send:out-1',
      fromAddress: 'alice@example.com',
      fromDisplayName: 'Alice Sender',
      replyTo: 'reply@example.com',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      bcc: ['dave@example.com'],
      subject: 'Project update',
      textBody: 'Hello plain',
      htmlBody: '<p>Hello html</p>',
      inReplyTo: '<msg-1@example.com>',
      references: ['<root@example.com>', '<msg-1@example.com>'],
    })

    const recipientRows = database
      .prepare('SELECT address, kind FROM outbound_recipients WHERE outbound_id = ? ORDER BY kind, address')
      .all('out-1') as Array<{ address: string; kind: string }>
    expect(recipientRows).toEqual([
      { address: 'dave@example.com', kind: 'bcc' },
      { address: 'carol@example.com', kind: 'cc' },
      { address: 'bob@example.com', kind: 'to' },
    ])

    expect(auditRows).toEqual([
      { action: 'outbound.draft', actor: 'user', target: 'out-1', result: 'ok' },
    ])
  })

  it('updates an existing draft in place without generating a new idempotency key', async () => {
    const { repository, service } = setup()

    const created = await service.saveDraft({
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'First subject',
      text: 'Draft v1',
    })
    const initial = repository.findById(created.id)
    expect(initial?.idempotencyKey).toBe(`send:${created.id}`)

    const updated = await service.saveDraft({
      id: created.id,
      from: 'alice@example.com',
      to: ['erin@example.com'],
      cc: ['frank@example.com'],
      subject: 'Revised subject',
      text: 'Draft v2',
    })
    expect(updated.id).toBe(created.id)

    const reread = repository.findById(created.id)
    expect(reread).toMatchObject({
      id: created.id,
      idempotencyKey: initial?.idempotencyKey,
      to: ['erin@example.com'],
      cc: ['frank@example.com'],
      bcc: [],
      subject: 'Revised subject',
      textBody: 'Draft v2',
    })
  })

  it('rejects empty recipients and malformed email addresses', async () => {
    const { service } = setup()

    const emptyTo = await failureOf(() =>
      service.saveDraft({
        from: 'alice@example.com',
        to: [],
        subject: 'No recipients',
      }),
    )
    expect(emptyTo.code).toBe('INVALID_ARGUMENT')

    const badTo = await failureOf(() =>
      service.saveDraft({
        from: 'alice@example.com',
        to: ['not-an-email'],
        subject: 'Bad recipient',
      }),
    )
    expect(badTo.code).toBe('INVALID_EMAIL')

    const badFrom = await failureOf(() =>
      service.saveDraft({
        from: 'bad-from',
        to: ['bob@example.com'],
        subject: 'Bad sender',
      }),
    )
    expect(badFrom.code).toBe('INVALID_EMAIL')
  })

  it('surfaces an explicit error on idempotency_key unique conflicts', () => {
    const { database } = setup()
    const repoWithFixedKey = createOutboundRepository({
      database,
      now: NOW,
      newId: () => 'custom-1',
    })
    repoWithFixedKey.saveDraft({
      fromAddress: 'alice@example.com',
      fromDisplayName: null,
      replyTo: null,
      to: ['bob@example.com'],
      cc: [],
      bcc: [],
      subject: 'One',
      textBody: 'Body',
      htmlBody: null,
      inReplyTo: null,
      references: [],
      idempotencyKey: 'send:shared-key',
    })

    const repo2 = createOutboundRepository({
      database,
      now: NOW,
      newId: () => 'custom-2',
    })
    expect(() =>
      repo2.saveDraft({
        fromAddress: 'alice@example.com',
        fromDisplayName: null,
        replyTo: null,
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Two',
        textBody: 'Body',
        htmlBody: null,
        inReplyTo: null,
        references: [],
        idempotencyKey: 'send:shared-key',
      }),
    ).toThrowError(AppErrorException)

    try {
      repo2.saveDraft({
        fromAddress: 'alice@example.com',
        fromDisplayName: null,
        replyTo: null,
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Two',
        textBody: 'Body',
        htmlBody: null,
        inReplyTo: null,
        references: [],
        idempotencyKey: 'send:shared-key',
      })
    } catch (error) {
      expect(error).toBeInstanceOf(AppErrorException)
      expect((error as AppErrorException).code).toBe('INVALID_ARGUMENT')
      expect((error as AppErrorException).message).toContain('幂等键')
    }
  })
})
