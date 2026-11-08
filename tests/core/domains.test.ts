import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createDomainService, normaliseDomainName, assertPlausibleDomainName } from '../../src/main/core/domains'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { createAuditWriter, type AuditEntry } from '../../src/main/core/audit'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'

/**
 * The domain service: A-09's three channels over a provider and the archive.
 *
 * Everything here is about behaviour a user can see or a rule the spec states:
 * capabilities drive send/receive, the create asks for receiving so an MX comes
 * back, a pending verification is a success rather than an error, and every write
 * leaves an audit row (§7.9).
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function makeService(options: { database?: MailDatabase; provider?: ReturnType<typeof createFakeProvider> } = {}) {
  const database = options.database ?? freshDatabase('mail-domains-')
  const provider = options.provider ?? createFakeProvider()
  const auditRows: AuditEntry[] = []
  const repository = createDomainRepository({ database, now: NOW })
  const service = createDomainService({
    provider,
    repository,
    audit: { record: (entry) => auditRows.push(entry) },
  })
  return { service, provider, database, repository, auditRows }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected a typed failure')
}

describe('domain name normalisation', () => {
  it('trims and lower-cases, because the API rejects mixed case as "already registered"', () => {
    // Measured 2026-11-07: `UPPER.Example.COM` came back as "This domain has
    // been registered already", i.e. the API treats it case-insensitively.
    expect(normaliseDomainName('  Example.COM  ')).toBe('example.com')
  })

  it('rejects what the user cannot have meant, without spending a round trip', () => {
    expect(() => assertPlausibleDomainName('')).toThrow(AppErrorException)
    expect(() => assertPlausibleDomainName('https://example.com/path')).toThrow(/https/)
    expect(() => assertPlausibleDomainName('not a domain')).toThrow(/空格/)
  })

  it('lets a merely unusual name through so Resend can have the final word', () => {
    // Resend owns the real validation and its message is shown verbatim; a local
    // regex that disagreed with it would reject valid names.
    expect(() => assertPlausibleDomainName('no-tld')).not.toThrow()
    expect(() => assertPlausibleDomainName('under_score.example.com')).not.toThrow()
  })
})

describe('domain service · list', () => {
  it('mirrors every Resend domain into the archive', async () => {
    const provider = createFakeProvider({
      seed: [
        { resendDomainId: 'rd-a', name: 'a.test', status: 'verified', canSend: true, canReceive: true },
        { resendDomainId: 'rd-b', name: 'b.test', status: 'pending', canSend: false, canReceive: false },
      ],
    })
    const { service, repository } = makeService({ provider })

    const listed = await service.list()
    expect(listed.map((domain) => domain.name)).toEqual(['a.test', 'b.test'])
    expect(repository.list()).toHaveLength(2)
  })

  it('reports send/receive from capabilities only', async () => {
    const provider = createFakeProvider({
      seed: [
        // Records exist, yet receiving is off: the flag must still read false.
        {
          resendDomainId: 'rd-a',
          name: 'a.test',
          status: 'verified',
          canSend: false,
          canReceive: false,
          records: [
            {
              record: 'Receiving',
              type: 'MX',
              name: 'a',
              value: 'stale.example.test',
            },
          ],
        },
      ],
    })
    const { service } = makeService({ provider })

    const [domain] = await service.list()
    expect(domain?.canSend).toBe(false)
    expect(domain?.canReceive).toBe(false)
  })

  it('keeps an existing DNS snapshot when a list refresh carries no records', async () => {
    // `domains.list` never returns records. Without this rule every refresh would
    // blank the DNS table the user is copying values from.
    const database = freshDatabase('mail-domains-')
    const repository = createDomainRepository({ database, now: NOW })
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
            },
          ],
        },
      ],
    })
    const { service } = makeService({ database, provider })

    const [listed] = await service.list()
    if (listed === undefined) throw new Error('no domain listed')
    // A verify reads the domain back, which is what stores the snapshot…
    const verified = await service.verify(listed.id)
    expect(verified.records).toHaveLength(1)

    // …and a later list refresh, which carries no records, must not erase it.
    await service.list()
    expect(repository.findByResendId('rd-a')?.records).toHaveLength(1)
  })

  it('does not delete a local row that Resend no longer lists', async () => {
    // §5 has no domain-removal channel in this ticket, and sender identities
    // reference the row. Deleting it here would break those references.
    const first = createFakeProvider({
      seed: [{ resendDomainId: 'rd-a', name: 'a.test', status: 'verified' }],
    })
    const { service } = makeService({ provider: first })
    await service.list()

    const empty = createFakeProvider()
    const second = makeService({ database: freshDatabase('mail-domains-'), provider: empty })
    await second.service.list()
    expect(second.repository.list()).toHaveLength(0)
  })
})

describe('domain service · create', () => {
  it('asks for receiving so the MX record is available immediately', async () => {
    const { service, auditRows } = makeService()

    const created = await service.create({ name: 'New.Example.Test' })

    // A-10: "创建域名后立刻出现 DNS 行". The record only exists because the
    // provider was asked for receiving at creation time.
    expect(created.name).toBe('new.example.test')
    expect(created.canReceive).toBe(true)
    expect(created.records?.some((record) => record.record === 'Receiving')).toBe(true)
    expect(auditRows).toEqual([
      { action: 'domain.create', actor: 'user', target: 'new.example.test', result: 'ok' },
    ])
  })

  it('surfaces a duplicate domain as INVALID_ARGUMENT with Resend own words', async () => {
    // The real adapter maps Resend's `validation_error` (measured: 403 for a
    // duplicate) to INVALID_ARGUMENT, because a name problem must not read as a
    // key problem. The fake injects that mapped outcome directly.
    const provider = createFakeProvider({
      failNext: {
        statusCode: 403,
        name: 'validation_error',
        message: 'The example.test domain has been registered already.',
      },
    })
    const { service, auditRows } = makeService({ provider })

    let thrown: AppErrorException | null = null
    try {
      await service.create({ name: 'example.test' })
    } catch (error) {
      thrown = error as AppErrorException
    }

    expect(thrown?.code).toBe('INVALID_ARGUMENT')
    expect(thrown?.message).toContain('has been registered already')
    // A failed write is still a write attempt (§7.9).
    expect(auditRows.at(-1)).toMatchObject({ action: 'domain.create', result: 'failed' })
  })

  it('does not store anything when the API rejects the name', async () => {
    const provider = createFakeProvider({
      failNext: {
        statusCode: 422,
        name: 'validation_error',
        message: 'The domain "nope" is invalid.',
      },
    })
    const { service, repository } = makeService({ provider })

    await expect(service.create({ name: 'nope' })).rejects.toThrow()
    expect(repository.list()).toHaveLength(0)
  })
})

describe('domain service · verify', () => {
  it('returns the post-request state, so a freshly verified domain shows its records', async () => {
    const provider = createFakeProvider({
      seed: [
        {
          resendDomainId: 'rd-a',
          name: 'a.test',
          status: 'pending',
          records: [
            {
              record: 'DKIM',
              type: 'TXT',
              name: 'resend._domainkey.a',
              value: 'p=fixture',
              rawStatus: 'pending',
            },
          ],
        },
      ],
    })
    const { service } = makeService({ provider })
    const [listed] = await service.list()
    if (listed === undefined) throw new Error('no domain listed')

    const verified = await service.verify(listed.id)
    expect(verified.id).toBe(listed.id)
    expect(verified.records?.length ?? 0).toBeGreaterThan(0)
  })

  it('treats "still pending" as success, not as an error', async () => {
    // Measured 2026-11-07 (issue 01): DNS propagation takes a minute or more, so
    // a verify that has not converged yet is a normal outcome. Reporting it as a
    // failure would tell the user their DNS is broken when it is merely early.
    const provider = createFakeProvider({
      seed: [{ resendDomainId: 'rd-a', name: 'a.test', status: 'pending' }],
    })
    const { service, auditRows } = makeService({ provider })
    const [listed] = await service.list()
    if (listed === undefined) throw new Error('no domain listed')

    const result = await service.verify(listed.id)
    // `pending` maps to `pending_dns`: the DNS is fine, Resend just has not
    // confirmed it yet.
    expect(result.status).toBe('pending_dns')
    expect(auditRows.at(-1)).toMatchObject({ action: 'domain.verify', result: 'ok' })
  })

  it('rejects an id this archive does not know', async () => {
    const { service } = makeService()
    expect(await codeOf(service.verify('no-such-id'))).toBe('INVALID_ARGUMENT')
  })

  it('records a failed verification in the audit trail', async () => {
    const provider = createFakeProvider({
      seed: [{ resendDomainId: 'rd-a', name: 'a.test', status: 'pending' }],
    })
    const failing = {
      ...provider,
      verifyDomain: vi.fn(async () => {
        throw new AppErrorException('NETWORK_ERROR', 'offline')
      }),
    }
    const { service, auditRows } = makeService({ provider: failing })
    const [listed] = await service.list()
    if (listed === undefined) throw new Error('no domain listed')

    expect(await codeOf(service.verify(listed.id))).toBe('NETWORK_ERROR')
    expect(auditRows.at(-1)).toMatchObject({ action: 'domain.verify', result: 'failed' })
  })
})

describe('domain service · the refresh is audited', () => {
  it('records the mirror-sync that list() performs', async () => {
    // §7.9 is a security invariant: "所有写操作落 audit_logs". A list refresh
    // inserts or updates `domains` rows, so it is a write — the earlier version
    // claimed every write was audited while skipping exactly this one.
    const { service, auditRows } = makeService()

    await service.list()

    expect(auditRows).toEqual([
      {
        action: 'domain.refresh',
        actor: 'system',
        target: '0 domain(s)',
        result: 'ok',
      },
    ])
  })

  it('records how many domains the refresh touched', async () => {
    const provider = createFakeProvider({
      seed: [
        { resendDomainId: 'rd-a', name: 'a.test', status: 'verified' },
        { resendDomainId: 'rd-b', name: 'b.test', status: 'pending' },
      ],
    })
    const { service, auditRows } = makeService({ provider })

    await service.list()

    expect(auditRows.at(-1)).toMatchObject({ action: 'domain.refresh', target: '2 domain(s)' })
  })

  it('records a failed refresh, which wrote nothing but is still the action', async () => {
    const provider = createFakeProvider({
      failNext: { statusCode: null, name: 'application_error', message: 'offline' },
    })
    const { service, auditRows } = makeService({ provider })

    await expect(service.list()).rejects.toThrow()
    expect(auditRows.at(-1)).toMatchObject({ action: 'domain.refresh', result: 'failed' })
  })

  it('leaves an audit row for every write a create performs too', async () => {
    const { service, auditRows } = makeService()
    await service.create({ name: 'new.example.test' })

    expect(auditRows.map((entry) => entry.action)).toEqual(['domain.create'])
  })
})

describe('domain service · audit failures', () => {
  it('does not lose a successful create because the audit row failed', async () => {
    // Same rule as the credential path: the user asked for the domain and Resend
    // created it, so a broken audit writer must not undo or hide that.
    const database = freshDatabase('mail-domains-')
    const provider = createFakeProvider()
    const repository = createDomainRepository({ database, now: NOW })
    const warnings: string[] = []
    const service = createDomainService({
      provider,
      repository,
      audit: {
        record: () => {
          throw new Error('audit table is gone')
        },
      },
      logger: {
        warn: (fields) => {
          warnings.push(fields.message ?? '')
        },
      },
    })

    const created = await service.create({ name: 'ok.example.test' })
    expect(created.name).toBe('ok.example.test')
    expect(warnings.join(' ')).toContain('audit')
  })
})
