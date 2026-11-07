import { afterEach, describe, expect, it } from 'vitest'
import { freshDatabase, cleanupDatabases } from '../db/temporary-database'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import type { ProviderDomain } from '../../src/main/resend/provider'
import type { MailDatabase } from '../../src/main/db'

/**
 * The domain repository: Resend's domain objects mirrored into the local
 * `domains` table (`docs/v1-scope.md` §4), with a DNS snapshot.
 *
 * The rules worth asserting are the ones issue 05 names:
 *  - `can_send` / `can_receive` come from `capabilities.*` (A-09), never from
 *    anything else;
 *  - `dns_snapshot` keeps Resend's raw records, and a refresh that carries no
 *    records must **not** erase a snapshot captured earlier;
 *  - the internal status enum is a mapping, with the raw string kept alongside.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function providerDomain(overrides: Partial<ProviderDomain> = {}): ProviderDomain {
  return {
    resendDomainId: 'rd-1',
    name: 'example.test',
    status: 'verified',
    region: 'ap-northeast-1',
    createdAt: '2026-11-06 04:10:53.464522+00',
    canSend: true,
    canReceive: true,
    records: [
      {
        record: 'Receiving',
        type: 'MX',
        name: 'example',
        value: 'receive-apne1.forge.rmta.net',
        ttl: 'Auto',
        priority: 10,
        status: 'verified',
        rawStatus: 'verified',
        routingPolicy: null,
      },
    ],
    ...overrides,
  }
}

function repository(database: MailDatabase = freshDatabase('mail-domains-')) {
  return createDomainRepository({ database, now: NOW })
}

/** Reads the raw row, so the assertions can inspect columns rather than mapped values. */
function rawRow(database: MailDatabase, resendDomainId: string) {
  return database
    .prepare('SELECT * FROM domains WHERE resend_domain_id = ?')
    .get(resendDomainId) as Record<string, unknown> | undefined
}

describe('domain repository · upsert', () => {
  it('stores capabilities, status and the raw Resend value', () => {
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    const saved = repo.upsert(providerDomain())
    expect(saved.canSend).toBe(true)
    expect(saved.canReceive).toBe(true)
    expect(saved.status).toBe('verified')
    expect(saved.rawStatus).toBe('verified')

    const row = rawRow(database, 'rd-1')
    expect(row?.['can_send']).toBe(1)
    expect(row?.['can_receive']).toBe(1)
    expect(row?.['purpose']).toBe('both')
    expect(row?.['status']).toBe('verified')
  })

  it('maps a disabled capability to 0 without consulting the record list', () => {
    // A-09's whole point: a domain can have DNS records and still not be able to
    // receive, so the flag must come from capabilities and nothing else.
    const repositoryWithRecords = repository()
    const saved = repositoryWithRecords.upsert(
      providerDomain({ canReceive: false, canSend: false, records: [] }),
    )
    expect(saved.canReceive).toBe(false)
    expect(saved.canSend).toBe(false)
  })

  it('updates the same row on a second upsert instead of duplicating', () => {
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    repo.upsert(providerDomain())
    repo.upsert(providerDomain({ status: 'pending', canSend: false }))

    const count = database.prepare('SELECT COUNT(*) AS n FROM domains').get() as { n: number }
    expect(count.n).toBe(1)
    expect(rawRow(database, 'rd-1')?.['status']).toBe('pending_dns')
  })

  it('keeps a distinct row per Resend domain id', () => {
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    repo.upsert(providerDomain({ resendDomainId: 'rd-1', name: 'a.test' }))
    repo.upsert(providerDomain({ resendDomainId: 'rd-2', name: 'b.test' }))

    const count = database.prepare('SELECT COUNT(*) AS n FROM domains').get() as { n: number }
    expect(count.n).toBe(2)
  })
})

describe('domain repository · DNS snapshot', () => {
  it('stores the records Resend returned, verbatim', () => {
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    repo.upsert(providerDomain())
    const raw = rawRow(database, 'rd-1')?.['dns_snapshot']
    expect(typeof raw).toBe('string')

    const snapshot = JSON.parse(String(raw)) as Array<Record<string, unknown>>
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      record: 'Receiving',
      type: 'MX',
      name: 'example',
      value: 'receive-apne1.forge.rmta.net',
      priority: 10,
    })
  })

  it('does not erase a snapshot when a refresh carries no records', () => {
    // `domains.list` never returns records. If a list refresh wiped the snapshot,
    // the page would lose the DNS table every time it re-listed — the exact bug
    // this rule exists to prevent.
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    repo.upsert(providerDomain())
    repo.upsert(providerDomain({ records: null }))

    const raw = rawRow(database, 'rd-1')?.['dns_snapshot']
    expect(raw).not.toBeNull()
    expect(JSON.parse(String(raw))).toHaveLength(1)
  })

  it('records an empty snapshot when Resend reported no records', () => {
    // `[]` is a fact ("this domain needs nothing"); `null` is an absence of data.
    const database = freshDatabase('mail-domains-')
    const repo = repository(database)

    repo.upsert(providerDomain({ records: [] }))
    expect(JSON.parse(String(rawRow(database, 'rd-1')?.['dns_snapshot']))).toEqual([])
  })

  it('returns the parsed records on read', () => {
    const repo = repository()
    repo.upsert(providerDomain())

    const [domain] = repo.list()
    expect(domain?.records).toHaveLength(1)
    expect(domain?.records?.[0]?.value).toBe('receive-apne1.forge.rmta.net')
  })
})

describe('domain repository · reads', () => {
  it('lists every domain with its snapshot parsed', () => {
    const repo = repository()
    repo.upsert(providerDomain({ resendDomainId: 'rd-1', name: 'a.test' }))
    repo.upsert(providerDomain({ resendDomainId: 'rd-2', name: 'b.test', records: [] }))

    const listed = repo.list()
    expect(listed).toHaveLength(2)
    expect(listed.map((domain) => domain.name).sort()).toEqual(['a.test', 'b.test'])
  })

  it('finds a domain by local id and by Resend id', () => {
    const repo = repository()
    const saved = repo.upsert(providerDomain())

    expect(repo.findById(saved.id)?.resendDomainId).toBe('rd-1')
    expect(repo.findByResendId('rd-1')?.id).toBe(saved.id)
    expect(repo.findById('nope')).toBeNull()
    expect(repo.findByResendId('nope')).toBeNull()
  })

  it('stamps lastCheckedAt and keeps createdAt stable across updates', () => {
    let clock = new Date('2026-11-07T12:00:00.000Z')
    const database = freshDatabase('mail-domains-')
    const repo = createDomainRepository({ database, now: () => clock })

    const first = repo.upsert(providerDomain())
    expect(first.lastCheckedAt).toBe('2026-11-07T12:00:00.000Z')

    clock = new Date('2026-11-07T13:30:00.000Z')
    const second = repo.upsert(providerDomain())
    expect(second.lastCheckedAt).toBe('2026-11-07T13:30:00.000Z')
    // The row keeps its identity: same local id, same created_at.
    expect(second.id).toBe(first.id)
    expect(second.createdAt).toBe(first.createdAt)
  })
})

describe('domain repository · display detail', () => {
  it('reports the raw Resend status and region from the response that produced the row', () => {
    // A-10: the page shows Resend's own words, and §4 fixes this table's columns
    // so there is nowhere to store them. They live in a per-process cache.
    const repo = repository()
    const saved = repo.upsert(providerDomain({ status: 'partially_failed' }))

    // `partially_failed` maps to the internal `failed`, and the raw word survives
    // so the user can match it against the Resend dashboard.
    expect(saved.status).toBe('failed')
    expect(saved.rawStatus).toBe('partially_failed')
    expect(saved.region).toBe('ap-northeast-1')
  })

  it('keeps the detail available through a read that did not produce it', () => {
    // `findById` returns a row read from SQLite; the detail has to be layered on.
    const repo = repository()
    const saved = repo.upsert(providerDomain({ status: 'pending' }))

    expect(repo.findById(saved.id)?.rawStatus).toBe('pending')
    expect(repo.findByResendId('rd-1')?.region).toBe('ap-northeast-1')
  })

  it('reports null rather than guessing when this process has not seen the domain', () => {
    // A restart empties the cache. The row still exists, so the page must show
    // "no detail captured" instead of inventing a Resend status.
    const database = freshDatabase('mail-domains-')
    createDomainRepository({ database }).upsert(providerDomain())

    const afterRestart = createDomainRepository({ database })
    const [domain] = afterRestart.list()
    expect(domain?.status).toBe('verified')
    expect(domain?.rawStatus).toBeNull()
    expect(domain?.region).toBeNull()
  })

  it('stops carrying detail for a domain that is no longer a row', () => {
    // The cache is pruned on read, so a long session cannot accumulate one entry
    // per domain ever seen. The observable consequence: after the row is gone and
    // the cache has been pruned, a lookup for that id reports no detail instead
    // of resurrecting a stale one.
    //
    // This is asserted through `list()` + a fresh read path rather than through a
    // re-upsert: a re-upsert would overwrite the stale entry anyway, which is how
    // an earlier version of this test passed with the pruning deleted.
    const database = freshDatabase('mail-domains-')
    const repo = createDomainRepository({ database })
    repo.upsert(providerDomain({ resendDomainId: 'rd-1', name: 'a.test' }))
    repo.upsert(providerDomain({ resendDomainId: 'rd-2', name: 'b.test' }))

    database.prepare('DELETE FROM domains WHERE resend_domain_id = ?').run('rd-2')
    const listed = repo.list()
    expect(listed.map((domain) => domain.resendDomainId)).toEqual(['rd-1'])

    // Re-insert the same Resend id directly, bypassing the cache, so the row is
    // back while the cache has had its chance to forget it.
    database
      .prepare(
        `INSERT INTO domains (id, resend_domain_id, domain_name, purpose, can_send, can_receive,
                              status, dns_snapshot, last_checked_at, created_at, updated_at)
         VALUES ('local-b2', 'rd-2', 'b.test', 'sending', 0, 0, 'verified', NULL, NULL, ?, ?)`,
      )
      .run('2026-11-07T12:00:00.000Z', '2026-11-07T12:00:00.000Z')

    // No upsert for rd-2 happened after the prune, so any detail here would have
    // to be leftover cache — exactly the leak the pruning removes.
    expect(repo.findByResendId('rd-2')?.rawStatus).toBeNull()
  })
})
