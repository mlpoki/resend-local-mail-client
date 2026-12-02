import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createIdentityService } from '../../src/main/core/identities'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import type { AuditEntry } from '../../src/main/core/audit'
import type { SenderIdentity } from '../../src/shared/schemas/identity-types'
import type { MailDatabase } from '../../src/main/db'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

/**
 * `sender_identities` through its one seam: the service the four `identity.*`
 * channels call (`docs/v1-implementation-spec.md` C-01).
 *
 * Everything asserted here is either a ticket checkbox or a rule the spec states:
 *
 *  - a malformed address is refused locally, without a round trip;
 *  - an identity may be saved against a domain that is not verified yet, but it is
 *    unusable as From until it is (`技术设计案` §6.2);
 *  - one default at a time, and `setDefault` answers with the whole list because
 *    the page has to repaint two rows, not one;
 *  - `email_address` is unique, with an error that says which address;
 *  - `update` changes display name and reply-to and can never change the address;
 *  - deleting a domain cascades to its identities, and **sent mail keeps its
 *    `from_address`** — history is not a foreign key.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-30T12:00:00.000Z')

/** Inserts a domain row the way `domains.repo` would, with only what this test needs. */
function seedDomain(
  database: MailDatabase,
  values: { id: string; name: string; status?: string; canSend?: boolean },
): void {
  const timestamp = NOW().toISOString()
  database
    .prepare(
      `INSERT INTO domains
         (id, resend_domain_id, domain_name, purpose, can_send, can_receive,
          status, dns_snapshot, last_checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?)`,
    )
    .run(
      values.id,
      `rd-${values.id}`,
      values.name,
      values.canSend === false ? 'receiving' : 'sending',
      values.canSend === false ? 0 : 1,
      values.status ?? 'verified',
      timestamp,
      timestamp,
    )
}

function makeService(options: { database?: MailDatabase; seeded?: boolean } = {}) {
  const database = options.database ?? freshDatabase('mail-identities-')
  if (options.seeded !== false) {
    seedDomain(database, { id: 'd-ok', name: 'example.com' })
    seedDomain(database, { id: 'd-pending', name: 'pending.example', status: 'pending_dns' })
    seedDomain(database, { id: 'd-nosend', name: 'nosend.example', canSend: false })
  }
  const auditRows: AuditEntry[] = []
  const service = createIdentityService({
    domains: createDomainRepository({ database }),
    repository: createIdentityRepository({ database, now: NOW }),
    audit: { record: (entry) => auditRows.push(entry) },
  })
  return { service, database, auditRows }
}

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected a typed failure')
}

async function messageOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    if (error instanceof AppErrorException) return error.message
    throw error
  }
  throw new Error('expected a typed failure')
}

function addressesOf(identities: SenderIdentity[]): string[] {
  return identities.map((identity) => identity.emailAddress)
}

describe('identity service · create', () => {
  it('stores a verified-domain address and derives its send capability', async () => {
    const { service, auditRows } = makeService()

    const created = await service.create({ emailAddress: 'Hello@Example.COM' })

    // Normalised: the UNIQUE index is case-sensitive, so `Hello@` and `hello@`
    // would otherwise be two rows for one mailbox.
    expect(created.emailAddress).toBe('hello@example.com')
    expect(created.domainId).toBe('d-ok')
    expect(created.domainName).toBe('example.com')
    expect(created.canSend).toBe(true)
    expect(created.usableForFrom).toBe(true)
    expect(created.isDefault).toBe(false)
    expect(created.createdAt).toBe(NOW().toISOString())
    expect(auditRows).toEqual([
      { action: 'identity.create', actor: 'user', target: created.id, result: 'ok' },
    ])
  })

  it('refuses a malformed address before writing anything', async () => {
    // The schema no longer uses `z.email()` (see `shared/schemas/identity.ts`), so this
    // is now the only gate — and it has to hold the shape itself, not lean on Zod.
    const { service, database } = makeService()

    for (const address of ['not-an-address', 'hello', 'hi@nodot', 'a b@example.com', '@example.com', 'hi@']) {
      expect(await codeOf(() => service.create({ emailAddress: address })), address).toBe(
        'INVALID_EMAIL',
      )
    }
    expect(database.prepare('SELECT COUNT(*) AS n FROM sender_identities').get()).toEqual({ n: 0 })
  })

  it('refuses an address whose domain is not in the local mirror', async () => {
    // §6.2 step 3: "检查域名是否已配置". The fix is the domain page, which is
    // exactly what §8 routes `DOMAIN_NOT_VERIFIED` to.
    const { service } = makeService()

    expect(await codeOf(() => service.create({ emailAddress: 'hi@unknown.test' }))).toBe(
      'DOMAIN_NOT_VERIFIED',
    )
  })

  it('saves against a domain that is not verified yet, but marks it unusable', async () => {
    // Ticket checkbox: "域名未验证时身份可保存但标灰、不可选为 From".
    const { service } = makeService()

    const pending = await service.create({ emailAddress: 'hi@pending.example' })
    const noSend = await service.create({ emailAddress: 'hi@nosend.example' })

    expect(pending.domainStatus).toBe('pending_dns')
    expect(pending.usableForFrom).toBe(false)
    expect(noSend.canSend).toBe(false)
    expect(noSend.usableForFrom).toBe(false)
    // Saved, not rejected: the spec's "允许用户保存为本地身份" is the point.
    expect(service.list()).toHaveLength(2)
  })

  it('names the address when the unique constraint is hit', async () => {
    const { service } = makeService()
    await service.create({ emailAddress: 'hello@example.com' })

    const message = await messageOf(() =>
      service.create({ emailAddress: 'HELLO@example.com' }),
    )
    // The check is on the normalised form, so a case variant must hit it too —
    // and the message has to name the address, or the user cannot tell which of
    // five identities they duplicated.
    expect(message).toContain('hello@example.com')
    expect(await codeOf(() => service.create({ emailAddress: 'hello@example.com' }))).toBe(
      'INVALID_ARGUMENT',
    )
    expect(service.list()).toHaveLength(1)
  })

  it('keeps one default: creating a second default demotes the first', async () => {
    const { service } = makeService()
    const first = await service.create({ emailAddress: 'a@example.com', isDefault: true })
    expect(first.isDefault).toBe(true)

    const second = await service.create({ emailAddress: 'b@example.com', isDefault: true })

    expect(second.isDefault).toBe(true)
    expect(service.list().filter((identity) => identity.isDefault)).toHaveLength(1)
    expect(service.list().find((identity) => identity.emailAddress === 'a@example.com')?.isDefault).toBe(
      false,
    )
  })

  it('does not make the first identity default by accident', async () => {
    // "默认" is chosen, not inferred: C-05's third fallback reads it, and inventing
    // a default would make that fallback silently succeed where the user never
    // nominated anyone.
    const { service } = makeService()
    await service.create({ emailAddress: 'a@example.com' })
    expect(service.list()[0]?.isDefault).toBe(false)
  })

  it('normalises the reply-to the same way it normalises the address', async () => {
    // Both land in the same column space as an address the app will later compare
    // against headers, so `Support@Example.COM` and `support@example.com` cannot be
    // two different values.
    const { service } = makeService()
    const created = await service.create({
      emailAddress: 'hi@example.com',
      replyTo: 'Support@Example.COM',
    })
    expect(created.replyTo).toBe('support@example.com')
  })

  it('refuses a malformed reply-to with INVALID_EMAIL, not a generic failure', async () => {
    // The reply-to is an address, so §8's address row applies to it too — the field
    // sits in the same form as the address, and its error has to point at a field.
    const { service, database } = makeService()
    expect(
      await codeOf(() =>
        service.create({ emailAddress: 'b@example.com', replyTo: 'not-an-address' }),
      ),
    ).toBe('INVALID_EMAIL')
    expect(database.prepare('SELECT COUNT(*) AS n FROM sender_identities').get()).toEqual({ n: 0 })
  })
})

describe('identity service · list', () => {
  it('returns the default first, then verified-before-unverified', async () => {
    const { service } = makeService()
    await service.create({ emailAddress: 'pending@pending.example' })
    await service.create({ emailAddress: 'plain@example.com' })
    await service.create({ emailAddress: 'boss@example.com', isDefault: true })

    // The page draws the From picker from this order, so "which one do I pick"
    // is answered by position as well as by the badge.
    expect(addressesOf(service.list())).toEqual([
      'boss@example.com',
      'plain@example.com',
      'pending@pending.example',
    ])
  })

  it('is empty on a fresh archive rather than throwing', async () => {
    const { service } = makeService({ seeded: false })
    expect(service.list()).toEqual([])
  })
})

describe('identity service · setDefault', () => {
  it('moves the flag and returns the whole list', async () => {
    const { service, auditRows } = makeService()
    const first = await service.create({ emailAddress: 'a@example.com', isDefault: true })
    const second = await service.create({ emailAddress: 'b@example.com' })

    const listed = await service.setDefault(second.id)

    // §5's return type is `SenderIdentity[]`, not the one row: two rows changed.
    expect(addressesOf(listed)).toEqual(['b@example.com', 'a@example.com'])
    expect(listed.find((identity) => identity.id === first.id)?.isDefault).toBe(false)
    expect(listed.find((identity) => identity.id === second.id)?.isDefault).toBe(true)
    expect(auditRows.at(-1)).toMatchObject({
      action: 'identity.setDefault',
      actor: 'user',
      target: second.id,
      result: 'ok',
    })
  })

  it('refuses an id this archive does not have', async () => {
    const { service } = makeService()
    expect(await codeOf(() => service.setDefault('no-such-id'))).toBe('INVALID_ARGUMENT')
  })

  it('leaves an existing default alone when it is set again', async () => {
    const { service } = makeService()
    const only = await service.create({ emailAddress: 'a@example.com', isDefault: true })

    const listed = await service.setDefault(only.id)

    expect(listed.filter((identity) => identity.isDefault)).toHaveLength(1)
  })
})

describe('identity service · update', () => {
  it('changes the display name and reply-to without touching the address', async () => {
    const { service } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })

    const updated = await service.update({
      id: created.id,
      displayName: 'Hello Team',
      replyTo: 'support@example.com',
    })

    expect(updated.emailAddress).toBe('hello@example.com')
    expect(updated.displayName).toBe('Hello Team')
    expect(updated.replyTo).toBe('support@example.com')
    // §4 has no `updated_at`, so the row's creation stamp must not move.
    expect(updated.createdAt).toBe(created.createdAt)
  })

  it('leaves an omitted field alone and clears an explicit null', async () => {
    const { service } = makeService()
    const created = await service.create({
      emailAddress: 'hello@example.com',
      displayName: 'Hello Team',
      replyTo: 'support@example.com',
    })

    const partial = await service.update({ id: created.id, displayName: 'Hi' })
    expect(partial.displayName).toBe('Hi')
    // Absent means "leave it": a form that only edits the name must not wipe the
    // reply-to it never showed.
    expect(partial.replyTo).toBe('support@example.com')

    const cleared = await service.update({ id: created.id, replyTo: null })
    expect(cleared.replyTo).toBeNull()
    expect(cleared.displayName).toBe('Hi')
  })

  it('refuses an address change and says to create a new identity instead', async () => {
    const { service } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })

    const message = await messageOf(() =>
      service.update({ id: created.id, emailAddress: 'other@example.com' }),
    )

    expect(message).toContain('新建')
    expect(await codeOf(() => service.update({ id: created.id, emailAddress: 'x@example.com' }))).toBe(
      'INVALID_ARGUMENT',
    )
    // And nothing was written on the way to the refusal: not the address, not the
    // name that came in the same payload.
    const [stored] = service.list()
    expect(stored?.emailAddress).toBe('hello@example.com')
  })

  it('refuses an update with nothing to change', async () => {
    const { service } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })
    expect(await codeOf(() => service.update({ id: created.id }))).toBe('INVALID_ARGUMENT')
  })

  it('refuses an unknown id', async () => {
    const { service } = makeService()
    expect(await codeOf(() => service.update({ id: 'nope', displayName: 'x' }))).toBe(
      'INVALID_ARGUMENT',
    )
  })
})

describe('identity service · audit', () => {
  it('records a refused create, not only a write that reached the table', async () => {
    // The module comment says "A failed attempt is recorded too: an identity that was
    // asked for and not created is exactly what an audit trail is for." An earlier
    // version only wrapped repository throws, so the three refusals *before* the write
    // (bad address, missing domain, duplicate) left no row at all — the comment was
    // describing something the code did not do.
    const { service, auditRows } = makeService()

    await codeOf(() => service.create({ emailAddress: 'not-an-address' }))
    await codeOf(() => service.create({ emailAddress: 'hi@unknown.test' }))
    await service.create({ emailAddress: 'hello@example.com' })
    await codeOf(() => service.create({ emailAddress: 'hello@example.com' }))

    expect(auditRows.map((entry) => entry.result)).toEqual(['failed', 'failed', 'ok', 'failed'])
    expect(auditRows.every((entry) => entry.action === 'identity.create')).toBe(true)
    expect(auditRows.filter((entry) => entry.result === 'failed').map((entry) => entry.target)).toEqual([
      undefined, undefined, undefined,
    ])
  })

  it('records a refused address change even though nothing was written', async () => {
    const { service, auditRows } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })
    auditRows.length = 0

    await codeOf(() => service.update({ id: created.id, emailAddress: 'other@example.com' }))

    expect(auditRows).toEqual([
      { action: 'identity.update', actor: 'user', target: created.id, result: 'failed' },
    ])
  })

  it('does not audit a no-op update that was refused for having nothing to change', async () => {
    // A refusal with no address in it is a bug in a caller, not a user action worth a
    // trail — and it must not be attributable to a row the user did not touch.
    const { service, auditRows } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })
    auditRows.length = 0

    await codeOf(() => service.update({ id: created.id }))

    expect(auditRows).toEqual([])
  })
})

describe('identity service · domain deletion', () => {
  it('cascades the identities away and leaves sent mail untouched', async () => {
    const { service, database } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com' })

    // A send recorded earlier, with the address as text rather than a foreign key.
    database
      .prepare(
        `INSERT INTO outbound_emails (id, from_address, subject, status, idempotency_key, created_at)
         VALUES (?, ?, ?, 'accepted', ?, ?)`,
      )
      .run('out-1', created.emailAddress, 'Earlier mail', 'send:out-1', NOW().toISOString())

    database.prepare('DELETE FROM domains WHERE id = ?').run('d-ok')

    expect(service.list()).toEqual([])
    // Ticket checkbox: "已发出的 from_address 不受影响". History must not depend on
    // a row that can be deleted.
    expect(database.prepare('SELECT from_address FROM outbound_emails WHERE id = ?').get('out-1')).toEqual({
      from_address: 'hello@example.com',
    })
  })

  it('frees the address for reuse after its domain is gone', async () => {
    // The UNIQUE index is on the address alone, so a cascade that left the row
    // behind would block re-registering the same address under a new domain row.
    const { service, database } = makeService()
    await service.create({ emailAddress: 'hello@example.com' })

    database.prepare('DELETE FROM domains WHERE id = ?').run('d-ok')
    seedDomain(database, { id: 'd-ok2', name: 'example.com' })

    const recreated = await service.create({ emailAddress: 'hello@example.com' })
    expect(recreated.domainId).toBe('d-ok2')
  })

  it('answers "not in the list" when the UI acts on a row a cascade removed', async () => {
    // A second window, or a page opened before someone deleted the domain, can hold
    // an id that no longer exists. Both writes must say so rather than surface a raw
    // constraint error or silently succeed on zero rows.
    const { service, database } = makeService()
    const created = await service.create({ emailAddress: 'hello@example.com', isDefault: true })

    database.prepare('DELETE FROM domains WHERE id = ?').run('d-ok')

    expect(await codeOf(() => service.setDefault(created.id))).toBe('INVALID_ARGUMENT')
    expect(await codeOf(() => service.update({ id: created.id, displayName: 'x' }))).toBe(
      'INVALID_ARGUMENT',
    )
  })
})

describe('identity service · deleteIdentity', () => {
  it('removes the identity, returns the updated list, and writes an audit row', async () => {
    const { service, auditRows } = makeService()
    const first = await service.create({ emailAddress: 'a@example.com', isDefault: true })
    const second = await service.create({ emailAddress: 'b@example.com' })
    auditRows.length = 0

    const listed = await service.deleteIdentity(first.id)

    expect(addressesOf(listed)).toEqual(['b@example.com'])
    expect(listed.some((identity) => identity.isDefault)).toBe(false)
    expect(service.list().map((identity) => identity.id)).toEqual([second.id])
    expect(auditRows).toEqual([
      {
        action: 'identity.delete',
        actor: 'user',
        target: `${first.id} (${first.emailAddress})`,
        result: 'ok',
      },
    ])
  })

  it('refuses an id that does not exist and records a failed audit entry', async () => {
    const { service, auditRows } = makeService()
    auditRows.length = 0

    expect(await codeOf(() => service.deleteIdentity('missing-id'))).toBe('INVALID_ARGUMENT')
    expect(auditRows).toEqual([
      { action: 'identity.delete', actor: 'user', result: 'failed' },
    ])
  })
})
