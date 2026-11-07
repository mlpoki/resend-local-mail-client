import { afterEach, describe, expect, it } from 'vitest'
import { createDomainHandlers } from '../../src/main/ipc/domain'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createDomainService } from '../../src/main/core/domains'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { Domain } from '../../src/shared/schemas/domain-types'

/**
 * The three `domain.*` channels through the real router, which is what the
 * renderer actually talks to: Zod validation, the `Ok`/`Err` envelope, and the
 * handler wiring all run here rather than being stubbed.
 */
afterEach(cleanupDatabases)

function setup() {
  const database = freshDatabase('mail-domain-ipc-')
  const provider = createFakeProvider({
    seed: [
      {
        resendDomainId: 'rd-a',
        name: 'a.test',
        status: 'verified',
        canSend: true,
        canReceive: true,
        records: [
          {
            record: 'Receiving',
            type: 'MX',
            name: 'a',
            value: 'receive.example.test',
            priority: 10,
            rawStatus: 'verified',
          },
        ],
      },
    ],
  })
  const service = createDomainService({
    provider,
    repository: createDomainRepository({ database }),
  })
  const router = createIpcRouter(createDomainHandlers({ service }))
  return { router }
}

/** Narrows an `Ok` envelope, failing the test with the error when it is not one. */
function dataOf<T>(result: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['router']>>): T {
  if (!result.ok) throw new Error(`expected Ok, got ${result.error.code}: ${result.error.message}`)
  return result.data as T
}

describe('domain IPC channels', () => {
  it('lists domains', async () => {
    const { router } = setup()
    const domains = dataOf<Domain[]>(await router('domain.list'))
    expect(domains).toHaveLength(1)
    expect(domains[0]?.name).toBe('a.test')
  })

  it('creates a domain and returns it with its DNS records', async () => {
    const { router } = setup()
    const created = dataOf<Domain>(await router('domain.create', { domainName: 'New.Test' }))
    expect(created.name).toBe('new.test')
    // A-10: "创建域名后立刻出现 DNS 行".
    expect(created.records?.some((record) => record.record === 'Receiving')).toBe(true)
  })

  it('verifies a domain by its local id', async () => {
    const { router } = setup()
    const [listed] = dataOf<Domain[]>(await router('domain.list'))
    if (listed === undefined) throw new Error('no domain listed')

    const verified = dataOf<Domain>(await router('domain.verify', { id: listed.id }))
    expect(verified.id).toBe(listed.id)
  })

  it('rejects an empty domain name with INVALID_ARGUMENT', async () => {
    const { router } = setup()
    expect(await router('domain.create', { domainName: '' })).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for domain.create' },
    })
  })

  it('rejects a payload with stray fields', async () => {
    // The schemas are strict on purpose: a typo'd field must not be silently
    // ignored, or a client can believe it set something it did not.
    const { router } = setup()
    expect(await router('domain.create', { domainName: 'a.test', region: 'eu-west-1' })).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for domain.create' },
    })
  })

  it('rejects a verify call without an id', async () => {
    const { router } = setup()
    const result = await router('domain.verify', {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('takes no arguments on domain.list', async () => {
    const { router } = setup()
    const result = await router('domain.list', { anything: true })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('returns a typed error when the API rejects the name', async () => {
    const database = freshDatabase('mail-domain-ipc-')
    const provider = createFakeProvider({
      failNext: {
        statusCode: 422,
        code: 'INVALID_ARGUMENT',
        message: 'The domain "nope" is invalid. Please try again.',
      },
    })
    const router = createIpcRouter(
      createDomainHandlers({
        service: createDomainService({
          provider,
          repository: createDomainRepository({ database }),
        }),
      }),
    )

    const result = await router('domain.create', { domainName: 'nope' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT')
      // A-10 requires Resend's own words, not a rewritten message.
      expect(result.error.message).toContain('is invalid')
    }
  })
})
