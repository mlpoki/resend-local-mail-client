import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SenderIdentity } from '../../shared/schemas/identity-types'

/**
 * The renderer's identity store (C-02).
 *
 * It sits beside the module it covers because `tests/` typechecks without DOM libs
 * (`window`), and this store talks to `window.api`. Same technique as
 * `stores/domains.test.ts`: a stubbed bridge, one module instance per test.
 *
 * The rules that matter, and that a page cannot check for itself:
 *
 *  - `setDefault` must take the whole list, because two rows change;
 *  - `update` must replace one row without reordering, because the main process
 *    owns the order;
 *  - a failed refresh keeps the last good list;
 *  - a duplicate address surfaces the main process's message, which is the only one
 *    naming the address.
 */

type Api = NonNullable<Window['api']>

function identity(overrides: Partial<SenderIdentity> = {}): SenderIdentity {
  return {
    id: 'id-1',
    domainId: 'd-1',
    emailAddress: 'hello@example.com',
    displayName: null,
    replyTo: null,
    isDefault: false,
    createdAt: '2026-11-30T12:00:00.000Z',
    domainName: 'example.com',
    domainStatus: 'verified',
    canSend: true,
    usableForFrom: true,
    ...overrides,
  }
}

interface FakeApi {
  api: Api
  list: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  setDefault: ReturnType<typeof vi.fn>
  delete: ReturnType<typeof vi.fn>
}

function fakeApi(): FakeApi {
  const list = vi.fn(async () => ({ ok: true as const, data: [] }))
  const create = vi.fn(async () => ({ ok: true as const, data: identity() }))
  const update = vi.fn(async () => ({ ok: true as const, data: identity() }))
  const setDefault = vi.fn(async () => ({ ok: true as const, data: [identity()] }))
  const remove = vi.fn(async () => ({ ok: true as const, data: [] }))
  const api = {
    identity: { list, create, update, setDefault, delete: remove },
  } as unknown as Api
  return { api, list, create, update, setDefault, delete: remove }
}

async function loadStore(api: Api | undefined) {
  vi.resetModules()
  vi.stubGlobal('window', { api })
  const alerts = await import('./runtime-alert')
  const identities = await import('./identities')
  return { ...alerts, ...identities }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('renderer identity store · refresh', () => {
  it('loads the list', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [identity()] })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()

    expect(state.identities.value).toHaveLength(1)
    expect(state.loaded.value).toBe(true)
  })

  it('keeps the last good list when a refresh fails', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValueOnce({ ok: true as const, data: [identity()] })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    fake.list.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'NETWORK_ERROR', message: 'offline' },
    })
    await state.refresh()

    expect(state.identities.value).toHaveLength(1)
    expect(state.error.value?.code).toBe('NETWORK_ERROR')
  })

  it('raises the shell banner for a rejected credential', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: false as const,
      error: { code: 'AUTH_INVALID', message: 'key gone' },
    })
    const { useIdentities, useRuntimeAlert } = await loadStore(fake.api)

    await useIdentities().refresh()
    expect(useRuntimeAlert().alert.value?.code).toBe('AUTH_INVALID')
  })

  it('exposes the default and the From-selectable rows', async () => {
    const fake = fakeApi()
    const rows = [
      identity({ id: 'a', emailAddress: 'a@example.com', isDefault: true }),
      identity({ id: 'b', emailAddress: 'b@pending.example', domainStatus: 'pending_dns', usableForFrom: false }),
      identity({ id: 'c', emailAddress: 'c@example.com' }),
    ]
    fake.list.mockResolvedValue({ ok: true as const, data: rows })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()

    expect(state.defaultIdentity.value?.id).toBe('a')
    // The pending-domain row is in the list but not offered as From (C-02).
    expect(state.selectableAsFrom.value.map((row) => row.id)).toEqual(['a', 'c'])
  })
})

describe('renderer identity store · create', () => {
  it('adds the row to the list', async () => {
    const fake = fakeApi()
    const created = identity({ id: 'id-2', emailAddress: 'new@example.com' })
    fake.create.mockResolvedValue({ ok: true as const, data: created })
    // The store re-reads after a create, so the list is what the main process reports.
    fake.list.mockResolvedValue({ ok: true as const, data: [created] })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const outcome = await state.create({ emailAddress: 'new@example.com' })

    expect(outcome.ok).toBe(true)
    expect(state.identities.value.map((row) => row.emailAddress)).toContain('new@example.com')
  })

  it('re-reads the list instead of splicing the returned row in', async () => {
    // `identity.create` returns one row, but a create-as-default changes two. Rebuilding
    // that locally meant copying the query's ORDER BY into the renderer, and the copy
    // could not match: `localeCompare` is ICU, SQLite's `ORDER BY` is BINARY, so a row
    // would jump on the next refresh. The store therefore re-reads — this test pins that
    // it does, and that the list on screen is whatever the query said.
    const fake = fakeApi()
    // The create returns a row, but the *list* the main process then reports is the
    // authority: it says the new row is default and the old one lost the flag.
    fake.create.mockResolvedValue({
      ok: true as const,
      data: identity({ id: 'new', emailAddress: 'zzz@example.com', isDefault: true }),
    })
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'new', emailAddress: 'zzz@example.com', isDefault: true }),
        identity({ id: 'old', emailAddress: 'aaa@example.com', isDefault: false }),
      ],
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const callsBefore = fake.list.mock.calls.length
    await state.create({ emailAddress: 'zzz@example.com', isDefault: true })

    expect(fake.list.mock.calls.length).toBe(callsBefore + 1)
    expect(state.identities.value.map((row) => row.id)).toEqual(['new', 'old'])
    expect(state.identities.value.filter((row) => row.isDefault).map((row) => row.id)).toEqual(['new'])
  })

  it('demotes the previous default when the new row is created as default', async () => {
    // C-02's checkbox on the create path, not only on `setDefault`. The main process
    // demotes inside its transaction (`identities.repo.ts#insert` → `clearDefaults`);
    // the store's job is to show that result, which the re-read does.
    const fake = fakeApi()
    fake.create.mockResolvedValue({
      ok: true as const,
      data: identity({ id: 'new', emailAddress: 'zzz@example.com', isDefault: true }),
    })
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'new', emailAddress: 'zzz@example.com', isDefault: true }),
        identity({ id: 'old', emailAddress: 'aaa@example.com', isDefault: false }),
      ],
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    await state.create({ emailAddress: 'zzz@example.com', isDefault: true })

    // Two rows wearing 默认 is the failure this pins: it would make `defaultIdentity`
    // ambiguous, and `reply.prepare`'s third fallback reads exactly that.
    expect(state.identities.value.filter((row) => row.isDefault).map((row) => row.id)).toEqual(['new'])
    expect(state.defaultIdentity.value?.id).toBe('new')
  })

  it('leaves the existing default alone when the new row is not a default', async () => {
    const fake = fakeApi()
    fake.create.mockResolvedValue({
      ok: true as const,
      data: identity({ id: 'new', emailAddress: 'zzz@example.com' }),
    })
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'old', emailAddress: 'aaa@example.com', isDefault: true }),
        identity({ id: 'new', emailAddress: 'zzz@example.com' }),
      ],
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    await state.create({ emailAddress: 'zzz@example.com' })

    expect(state.identities.value.filter((row) => row.isDefault).map((row) => row.id)).toEqual(['old'])
  })

  it('surfaces the main process message for a duplicate address', async () => {
    const fake = fakeApi()
    fake.create.mockResolvedValue({
      ok: false as const,
      error: {
        code: 'INVALID_ARGUMENT',
        message: '这个地址已经有发件身份了：hello@example.com。同一个地址只能登记一次。',
      },
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    const outcome = await state.create({ emailAddress: 'hello@example.com' })

    expect(outcome.ok).toBe(false)
    // The address only appears in the main process's words, so a generic copy would
    // lose the one piece of information the user needs.
    expect(state.createError.value).toContain('hello@example.com')
  })
})

describe('renderer identity store · update', () => {
  it('replaces the row in place without reordering', async () => {
    const fake = fakeApi()
    const rows = [
      identity({ id: 'a', emailAddress: 'a@example.com' }),
      identity({ id: 'b', emailAddress: 'b@example.com' }),
    ]
    fake.list.mockResolvedValue({ ok: true as const, data: rows })
    fake.update.mockResolvedValue({
      ok: true as const,
      data: identity({ id: 'b', emailAddress: 'b@example.com', displayName: 'Bee' }),
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    await state.update({ id: 'b', displayName: 'Bee' })

    // C-02: "编辑显示名后列表即时更新". Content changes; position does not.
    expect(state.identities.value.map((row) => row.id)).toEqual(['a', 'b'])
    expect(state.identities.value[1]?.displayName).toBe('Bee')
  })

  it('keeps the update message on the row it belongs to', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [identity({ id: 'a' })] })
    fake.update.mockResolvedValue({
      ok: false as const,
      error: { code: 'INVALID_ARGUMENT', message: '地址不能改' },
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    await state.update({ id: 'a', displayName: 'x' })

    expect(state.updateErrorFor('a')).toBe('地址不能改')
    expect(state.updateErrorFor('other')).toBeNull()
  })

  it('clears the error when the same row is retried successfully', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [identity({ id: 'a' })] })
    fake.update
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'DATABASE_ERROR', message: 'disk full' },
      })
      .mockResolvedValueOnce({ ok: true as const, data: identity({ id: 'a', displayName: 'ok' }) })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    await state.update({ id: 'a', displayName: 'x' })
    expect(state.updateErrorFor('a')).not.toBeNull()

    await state.update({ id: 'a', displayName: 'ok' })
    expect(state.updateErrorFor('a')).toBeNull()
  })
})

describe('renderer identity store · setDefault', () => {
  it('replaces the whole list so the old default loses its badge', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'a', emailAddress: 'a@example.com', isDefault: true }),
        identity({ id: 'b', emailAddress: 'b@example.com' }),
      ],
    })
    // What the main process returns: both rows, flags swapped.
    fake.setDefault.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'b', emailAddress: 'b@example.com', isDefault: true }),
        identity({ id: 'a', emailAddress: 'a@example.com', isDefault: false }),
      ],
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const outcome = await state.setDefault('b')

    expect(outcome.ok).toBe(true)
    // The checkbox: "设默认后旧默认失去标记". Patching one row would leave 'a' badged.
    expect(state.identities.value.filter((row) => row.isDefault).map((row) => row.id)).toEqual(['b'])
    expect(state.identities.value[0]?.id).toBe('b')
  })

  it('reports a failure and leaves the list alone', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [identity({ id: 'a', emailAddress: 'a@example.com', isDefault: true })],
    })
    fake.setDefault.mockResolvedValue({
      ok: false as const,
      error: { code: 'INVALID_ARGUMENT', message: '不在列表里' },
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const outcome = await state.setDefault('gone')

    expect(outcome.ok).toBe(false)
    expect(state.identities.value[0]?.isDefault).toBe(true)
  })
})

describe('renderer identity store · remove', () => {
  it('replaces the list with the server response on delete', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        identity({ id: 'a', emailAddress: 'a@example.com', isDefault: true }),
        identity({ id: 'b', emailAddress: 'b@example.com' }),
      ],
    })
    fake.delete.mockResolvedValue({
      ok: true as const,
      data: [identity({ id: 'b', emailAddress: 'b@example.com' })],
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const outcome = await state.remove('a')

    expect(outcome.ok).toBe(true)
    expect(fake.delete).toHaveBeenCalledWith({ id: 'a' })
    expect(state.identities.value.map((row) => row.id)).toEqual(['b'])
    expect(state.deletingId.value).toBeNull()
  })

  it('keeps the list and surfaces error when delete fails', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [identity({ id: 'a', emailAddress: 'a@example.com' })],
    })
    fake.delete.mockResolvedValue({
      ok: false as const,
      error: { code: 'INVALID_ARGUMENT', message: '不在列表里' },
    })
    const { useIdentities } = await loadStore(fake.api)

    const state = useIdentities()
    await state.refresh()
    const outcome = await state.remove('a')

    expect(outcome.ok).toBe(false)
    expect(state.identities.value.map((row) => row.id)).toEqual(['a'])
    expect(state.error.value?.message).toBe('不在列表里')
    expect(state.deletingId.value).toBeNull()
  })
})
