import { afterEach, describe, expect, it } from 'vitest'
import { createOutboundDraftService } from '../../src/main/core/outbound'
import { createResolveUnknownService } from '../../src/main/core/resolve-unknown'
import { createSendService } from '../../src/main/core/send'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { createOutboundRepository } from '../../src/main/db/outbound.repo'
import { createOutboundDraftHandlers } from '../../src/main/ipc/outbound-draft'
import { createOutboundListHandlers } from '../../src/main/ipc/outbound-list'
import { createOutboundResolveHandlers } from '../../src/main/ipc/outbound-resolve'
import { createOutboundSendHandlers } from '../../src/main/ipc/outbound-send'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

function setupRouter(sendOutcomes: Array<{ id: string } | { error: unknown }> = []) {
  let clockMs = Date.parse('2026-12-01T10:00:00.000Z')
  const now = () => {
    clockMs += 1000
    return new Date(clockMs)
  }

  const database = freshDatabase('ipc-outbound-')
  const domains = createDomainRepository({ database, now })
  const domain = domains.upsert({
    resendDomainId: 'rd-ipc-1',
    name: 'example.com',
    status: 'verified',
    region: 'us-east-1',
    createdAt: '2026-12-01T09:00:00.000Z',
    canSend: true,
    canReceive: true,
    records: null,
  })
  const identities = createIdentityRepository({ database, now })
  identities.insert({
    emailAddress: 'alice@example.com',
    domainId: domain.id,
    displayName: 'Alice',
    replyTo: null,
    isDefault: true,
  })

  const repository = createOutboundRepository({ database, now })
  const draftService = createOutboundDraftService({ repository, identities })
  const provider = createFakeProvider({ sendOutcomes })
  const sendService = createSendService({
    repository,
    domains,
    provider: () => provider,
    now,
    sleep: async () => {},
  })
  const resolveService = createResolveUnknownService({ repository, sendService, now })

  return createIpcRouter({
    ...createOutboundDraftHandlers({ service: draftService }),
    ...createOutboundSendHandlers({ service: sendService }),
    ...createOutboundListHandlers({ repository }),
    ...createOutboundResolveHandlers({ service: resolveService }),
  })
}

describe('outbound IPC handlers', () => {
  it('round-trips draft, send, list pagination, and resolveUnknown', async () => {
    const router = setupRouter([
      { error: { statusCode: 500, name: 'internal_server_error', message: 'Upstream 500' } },
      { id: 're_ok_2' },
    ])

    const d1 = await router('outbound.draft', {
      from: 'alice@example.com',
      to: ['bob@example.com'],
      subject: 'First',
      text: 'One',
    })
    expect(d1).toEqual({ ok: true, data: { id: expect.any(String) } })
    const id1 = (d1 as { ok: true; data: { id: string } }).data.id

    const send1 = await router('outbound.send', { id: id1 })
    expect(send1).toEqual({
      ok: true,
      data: { status: 'unknown' },
    })

    const d2 = await router('outbound.draft', {
      from: 'alice@example.com',
      to: ['carol@example.com'],
      subject: 'Second',
      text: 'Two',
    })
    const id2 = (d2 as { ok: true; data: { id: string } }).data.id

    const resolved = await router('outbound.resolveUnknown', {
      id: id1,
      decision: 'accept',
      confirmed: true,
    })
    expect(resolved).toEqual({ ok: true, data: undefined })

    const page1 = await router('outbound.list', { limit: 1 })
    expect(page1.ok).toBe(true)
    if (page1.ok) {
      const p1 = page1.data as { rows: Array<{ id: string }>; nextCursor: string | null }
      expect(p1.rows).toHaveLength(1)
      expect(p1.rows[0]?.id).toBe(id2)
      expect(p1.nextCursor).not.toBeNull()

      const page2 = await router('outbound.list', { cursor: p1.nextCursor!, limit: 1 })
      expect(page2.ok).toBe(true)
      if (page2.ok) {
        const p2 = page2.data as { rows: Array<{ id: string; errorCode: string | null }>; nextCursor: string | null }
        expect(p2.rows).toHaveLength(1)
        expect(p2.rows[0]?.id).toBe(id1)
        expect(p2.rows[0]?.errorCode).toBe('MANUAL_ACCEPTED')
        expect(p2.nextCursor).toBeNull()
      }
    }
  })

  it('rejects invalid payloads and tampered cursors with INVALID_ARGUMENT', async () => {
    const router = setupRouter()

    expect(
      await router('outbound.draft', {
        from: 'alice@example.com',
        to: [],
        subject: 'Empty',
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })

    expect(
      await router('outbound.resolveUnknown', {
        id: 'some-id',
        decision: 'accept',
        confirmed: false,
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })

    expect(
      await router('outbound.list', {
        cursor: 'not-valid-base64-json',
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
  })
})
