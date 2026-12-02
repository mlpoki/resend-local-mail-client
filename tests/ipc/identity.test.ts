import { afterEach, describe, expect, it } from 'vitest'
import { createIdentityHandlers } from '../../src/main/ipc/identity'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { createIdentityService } from '../../src/main/core/identities'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { createApi } from '../../src/preload/api'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'
import type { SenderIdentity } from '../../src/shared/schemas/identity-types'
import type { InvokeIpc } from '../../src/shared/ipc'

/**
 * The four `identity.*` channels through the real router **and the real preload
 * surface**.
 *
 * C-01's acceptance says "四个通道经 `preload` 往返一次": the point is not that the
 * handler works, but that `window.api.identity.create(...)` reaches it with the
 * right payload. So the test drives the same `createApi` object the preload script
 * exposes, wired to the router exactly as `main/index.ts` wires it.
 *
 * Every payload here is what a renderer would send — field names, nesting and all —
 * so a rename on one side of the bridge is caught rather than papered over.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-30T12:00:00.000Z')

function seedDomain(database: MailDatabase, values: { id: string; name: string; status?: string; canSend?: boolean }): void {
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

function setupRouter() {
  const database = freshDatabase('mail-identity-ipc-')
  seedDomain(database, { id: 'd-ok', name: 'example.com' })
  seedDomain(database, { id: 'd-pending', name: 'pending.example', status: 'pending_dns' })

  const service = createIdentityService({
    domains: createDomainRepository({ database }),
    repository: createIdentityRepository({ database, now: NOW }),
  })
  return { router: createIpcRouter(createIdentityHandlers({ service })), database }
}

function setup() {
  const { router, database } = setupRouter()
  // The preload script's own code path: one `invoke` per channel.
  const invoke: InvokeIpc = (channel, payload) => router(channel, payload)
  const api = createApi(invoke)
  return { api, router, database }
}

describe('identity channels · the preload round trip', () => {
  it('registers an address under a domain stored with mixed case', async () => {
    const { api, database } = setup()
    seedDomain(database, { id: 'd-mixed', name: 'Mail.Example.com' })

    expect(await api.identity.create({ emailAddress: 'hello@mail.example.com' })).toMatchObject({
      ok: true,
      data: { domainId: 'd-mixed', emailAddress: 'hello@mail.example.com', usableForFrom: true },
    })
  })

  it('creates, edits and promotes through window.api, and lists the result', async () => {
    const { api } = setup()

    const created = await api.identity.create({
      emailAddress: 'Hello@Example.com',
      displayName: 'Hello',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const identity = created.data as SenderIdentity
    expect(identity.emailAddress).toBe('hello@example.com')
    expect(identity.usableForFrom).toBe(true)

    const renamed = await api.identity.update({ id: identity.id, displayName: 'Hello Team' })
    expect(renamed.ok).toBe(true)
    if (renamed.ok) expect((renamed.data as SenderIdentity).displayName).toBe('Hello Team')

    const other = await api.identity.create({ emailAddress: 'notice@example.com' })
    if (!other.ok) throw new Error('second create failed')

    const promoted = await api.identity.setDefault({ id: identity.id })
    expect(promoted.ok).toBe(true)
    if (promoted.ok) {
      const rows = promoted.data as SenderIdentity[]
      expect(rows.filter((row) => row.isDefault).map((row) => row.emailAddress)).toEqual([
        'hello@example.com',
      ])
      expect(rows).toHaveLength(2)
    }

    const listed = await api.identity.list()
    expect(listed.ok).toBe(true)
    if (!listed.ok) return
    expect((listed.data as SenderIdentity[]).map((row) => row.emailAddress)).toEqual([
      'hello@example.com',
      'notice@example.com',
    ])
    expect(((listed.data as SenderIdentity[])[0] as SenderIdentity).displayName).toBe('Hello Team')
  })

  it('hands the renderer the derived From capability, not a stored flag', async () => {
    // The page greys a row out from these three fields. Without `usableForFrom` the
    // renderer would have to re-derive §6.2's rule and could disagree with C-05.
    const { api } = setup()
    const added = await api.identity.create({ emailAddress: 'hi@pending.example' })
    if (!added.ok) throw new Error('create failed')

    const identity = added.data as SenderIdentity
    expect(identity.domainStatus).toBe('pending_dns')
    expect(identity.canSend).toBe(true)
    expect(identity.usableForFrom).toBe(false)
  })

  it('deletes an identity through window.api and returns the remaining list', async () => {
    const { api } = setup()
    const first = await api.identity.create({ emailAddress: 'a@example.com', isDefault: true })
    const second = await api.identity.create({ emailAddress: 'b@example.com' })
    if (!first.ok || !second.ok) throw new Error('create failed')

    const deleted = await api.identity.delete({ id: (first.data as SenderIdentity).id })
    expect(deleted.ok).toBe(true)
    if (deleted.ok) {
      expect((deleted.data as SenderIdentity[]).map((row) => row.emailAddress)).toEqual([
        'b@example.com',
      ])
    }
  })
})

describe('identity channels · invalid arguments', () => {
  it.each(['not-an-address', 'hello..team@example.com'])('returns INVALID_EMAIL for malformed address %s', async (emailAddress) => {
    // §8 gives the address its own code and copy ("地址格式错 → 输入框内联错误"). The
    // schema deliberately does not use `z.email()`: that would reject the payload at
    // the router with `INVALID_ARGUMENT` and the English message "Invalid arguments
    // for identity.create", which the page would then show verbatim in the field.
    const { api } = setup()
    const result = await api.identity.create({ emailAddress })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_EMAIL')
      expect(result.error.message).toContain('发件地址')
      expect(result.error.message).not.toContain(emailAddress)
    }
  })

  it('returns INVALID_ARGUMENT for a payload that is not a string at all', async () => {
    // The schema keeps the shape check, so a non-string is still a rejected payload
    // rather than reaching the handler.
    const { router } = setup()
    const result = await router('identity.create', { emailAddress: 42 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('returns INVALID_ARGUMENT for a stray field, so a typo is never silently ignored', async () => {
    const { api } = setup()
    const result = await api.identity.create({
      emailAddress: 'hi@example.com',
      isdefault: true,
    } as unknown as { emailAddress: string })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('returns INVALID_ARGUMENT when setDefault has no id', async () => {
    const { api } = setup()
    const result = await api.identity.setDefault({} as unknown as { id: string })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
  })

  it('returns INVALID_ARGUMENT when delete has missing id or extra fields', async () => {
    const { api } = setup()
    const missing = await api.identity.delete({} as unknown as { id: string })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT')

    const extra = await api.identity.delete({ id: 'abc', extra: true } as unknown as { id: string })
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.error.code).toBe('INVALID_ARGUMENT')
  })

  it('takes no payload on identity.list', async () => {
    const { api, router } = setup()
    // Injecting the payload at the transport level is exactly where a stray value
    // would arrive if some caller forwarded one — the typed method takes none.
    const result = await router('identity.list', { anything: true })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT')
    expect(api.identity.list.length).toBe(0)
  })

  it('returns INVALID_ARGUMENT when update names an address', async () => {
    // The schema accepts the field so the message can exist; the code is still
    // INVALID_ARGUMENT, which is what C-01 asks a refused argument to report.
    const { api } = setup()
    const created = await api.identity.create({ emailAddress: 'hi@example.com' })
    if (!created.ok) throw new Error('create failed')
    const id = (created.data as SenderIdentity).id

    const result = await api.identity.update({ id, emailAddress: 'other@example.com' })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT')
      expect(result.error.message).toContain('新建')
    }
  })

  it('reports a duplicate address as INVALID_ARGUMENT naming it', async () => {
    const { api } = setup()
    await api.identity.create({ emailAddress: 'hi@example.com' })
    const duplicate = await api.identity.create({ emailAddress: 'HI@example.com' })

    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('INVALID_ARGUMENT')
      expect(duplicate.error.message).toContain('hi@example.com')
    }
  })
})
