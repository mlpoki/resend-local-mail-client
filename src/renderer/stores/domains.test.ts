import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Domain, DomainRecord } from '../../shared/schemas/domain-types'

/**
 * The renderer's domain store.
 *
 * It sits next to the module it covers because `tests/` typechecks without DOM
 * libs (`window`), and this store talks to `window.api`.
 *
 * What matters here is the small set of rules the page depends on:
 *  - the list is the source of truth, and a failed refresh keeps the last good
 *    list rather than blanking the page;
 *  - `canReceive`/`canSend` come straight from the payload, so a test can prove
 *    the UI never recomputes them from the record list;
 *  - a receiving-disabled domain is distinguishable from an empty inbox
 *    (A-10's strongest warning: no "暂无来信" for a broken channel).
 */
const KEY_DOMAIN = 're_TEST_DOMAIN_STORE_0001'

type Api = NonNullable<Window['api']>

function record(overrides: Partial<DomainRecord> = {}): DomainRecord {
  return {
    record: 'Receiving',
    type: 'MX',
    name: 'ml',
    value: 'receive-apne1.forge.rmta.net',
    ttl: 'Auto',
    priority: 10,
    status: 'verified',
    rawStatus: 'verified',
    routingPolicy: null,
    ...overrides,
  }
}

function domain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'local-1',
    resendDomainId: 'rd-1',
    name: 'ml.example.test',
    status: 'verified',
    rawStatus: 'verified',
    region: 'ap-northeast-1',
    createdAt: '2026-11-06 04:10:53.464522+00',
    canSend: true,
    canReceive: true,
    records: [record()],
    lastCheckedAt: '2026-11-07T12:00:00.000Z',
    ...overrides,
  }
}

interface FakeApi {
  api: Api
  list: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  verify: ReturnType<typeof vi.fn>
  status: ReturnType<typeof vi.fn>
}

function fakeApi(): FakeApi {
  const list = vi.fn(async () => ({ ok: true as const, data: [] }))
  const create = vi.fn(async () => ({ ok: true as const, data: domain() }))
  const verify = vi.fn(async () => ({ ok: true as const, data: domain() }))
  const status = vi.fn(async () => ({ ok: true as const, data: { configured: true } }))
  const api = { domain: { list, create, verify }, credential: { status } } as unknown as Api
  return { api, list, create, verify, status }
}

async function loadStore(api: Api | undefined) {
  vi.resetModules()
  vi.stubGlobal('window', { api })
  // Import the alert store first so both modules share one instance after reset;
  // the domain store raises banners through it.
  const alerts = await import('./runtime-alert')
  const domains = await import('./domains')
  return { ...alerts, ...domains }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('renderer domain store · refresh', () => {
  it('loads the domain list', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain()] })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    expect(state.domains.value).toHaveLength(1)
    expect(state.domains.value[0]?.name).toBe('ml.example.test')
  })

  it('keeps the last good list when a refresh fails', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValueOnce({ ok: true as const, data: [domain()] })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()

    fake.list.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'NETWORK_ERROR', message: 'offline' },
    })
    await state.refresh()

    // Blanking the table would look like "you have no domains" — the opposite of
    // what happened.
    expect(state.domains.value).toHaveLength(1)
    expect(state.error.value).not.toBeNull()
  })

  it('exposes a typed error code so the page can pick copy', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: false as const,
      error: { code: 'AUTH_INVALID', message: 'key gone' },
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    expect(state.error.value?.code).toBe('AUTH_INVALID')
  })

  it('raises the runtime banner for a rejected credential', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: false as const,
      error: { code: 'AUTH_INVALID', message: 'key gone' },
    })
    const { useDomains, useRuntimeAlert } = await loadStore(fake.api)

    await useDomains().refresh()
    expect(useRuntimeAlert().alert.value?.code).toBe('AUTH_INVALID')
  })

  it('reports loading while a refresh is in flight', async () => {
    const fake = fakeApi()
    const gate: { release?: () => void } = {}
    fake.list.mockImplementation(
      async () =>
        new Promise((resolve) => {
          gate.release = () => resolve({ ok: true as const, data: [] })
        }),
    )
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    const inFlight = state.refresh()
    expect(state.loading.value).toBe(true)
    gate.release?.()
    await inFlight
    expect(state.loading.value).toBe(false)
  })
})

describe('renderer domain store · create', () => {
  it('adds the created domain to the list immediately', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [] })
    const created = domain({ id: 'local-2', name: 'new.example.test' })
    fake.create.mockResolvedValue({ ok: true as const, data: created })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    await state.create('new.example.test')

    // A-10: 创建域名后立刻出现 DNS 行 — no second round trip required.
    expect(state.domains.value.map((item) => item.name)).toContain('new.example.test')
  })

  it('replaces an existing row when the created domain matches one', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain()] })
    fake.create.mockResolvedValue({
      ok: true as const,
      data: domain({ status: 'pending_dns' }),
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    await state.create('ml.example.test')

    expect(state.domains.value).toHaveLength(1)
    expect(state.domains.value[0]?.status).toBe('pending_dns')
  })

  it('surfaces the Resend message instead of a generic failure', async () => {
    const fake = fakeApi()
    fake.create.mockResolvedValue({
      ok: false as const,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'The example.test domain has been registered already.',
      },
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    const outcome = await state.create('example.test')

    // A-10: 验证失败展示 Resend 原文 — the same rule applies to a rejected create.
    expect(outcome).toMatchObject({ ok: false })
    expect(state.createError.value).toContain('has been registered already')
  })

  it('does not add anything when the create fails', async () => {
    const fake = fakeApi()
    fake.create.mockResolvedValue({
      ok: false as const,
      error: { code: 'INVALID_ARGUMENT', message: 'nope' },
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.create('nope')
    expect(state.domains.value).toHaveLength(0)
  })
})

describe('renderer domain store · verify', () => {
  it('replaces the row with the post-verify state', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [domain({ status: 'pending_dns', records: [] })],
    })
    fake.verify.mockResolvedValue({ ok: true as const, data: domain({ status: 'verified' }) })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    await state.verify('local-1')

    expect(state.domains.value[0]?.status).toBe('verified')
    expect(state.domains.value[0]?.records).toHaveLength(1)
  })

  it('keeps Resend own words when verification cannot run', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain()] })
    fake.verify.mockResolvedValue({
      ok: false as const,
      error: { code: 'UNKNOWN_ERROR', message: 'Domain not found' },
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    const outcome = await state.verify('local-1')

    expect(outcome).toMatchObject({ ok: false })
    expect(state.verifyError.value).toContain('Domain not found')
    // Scoped to the domain that failed, so the page cannot show it beside another
    // row's expanded detail.
    expect(state.verifyErrorFor('local-1')).toContain('Domain not found')
    expect(state.verifyErrorFor('another-id')).toBeNull()
  })

  it('tracks which row is verifying, so only that button shows a spinner', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [domain({ id: 'a' }), domain({ id: 'b', name: 'other.test' })],
    })
    const gate: { release?: () => void } = {}
    fake.verify.mockImplementation(
      async () =>
        new Promise((resolve) => {
          gate.release = () => resolve({ ok: true as const, data: domain() })
        }),
    )
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    const inFlight = state.verify('a')
    expect(state.verifyingId.value).toBe('a')
    gate.release?.()
    await inFlight
    expect(state.verifyingId.value).toBeNull()
  })
})

describe('renderer domain store · derived channel state', () => {
  it('reports whether any domain can receive, from the payload flags', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: true as const,
      data: [
        // Records exist, but receiving is disabled: the derived flag must be
        // false, or the inbox would claim a working channel it does not have.
        domain({ id: 'a', canReceive: false, records: [record()] }),
      ],
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    expect(state.hasReceivingChannel.value).toBe(false)
  })

  it('reports a receiving channel when a domain can receive', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain({ canReceive: true })] })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    expect(state.hasReceivingChannel.value).toBe(true)
  })

  it('does not claim a channel while the list is unknown', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({
      ok: false as const,
      error: { code: 'NETWORK_ERROR', message: 'offline' },
    })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    // "Unknown" is not "yes": a banner that can never fire is worse than none,
    // and a banner that fires on a network error would be wrong.
    expect(state.hasReceivingChannel.value).toBeNull()
  })

  it('finds a domain by id for the detail panel', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain({ id: 'a' })] })
    const { useDomains } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    expect(state.byId('a')?.id).toBe('a')
    expect(state.byId('missing')).toBeNull()
  })
})

describe('renderer domain store · reset', () => {
  it('drops state between sessions', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValue({ ok: true as const, data: [domain()] })
    const { useDomains, resetDomainStore } = await loadStore(fake.api)

    const state = useDomains()
    await state.refresh()
    resetDomainStore()

    expect(state.domains.value).toHaveLength(0)
    expect(state.error.value).toBeNull()
    expect(state.createError.value).toBeNull()
    expect(state.verifyError.value).toBeNull()
    expect(state.hasReceivingChannel.value).toBeNull()
  })
})

// Keeps the unused fixture name honest: the store must never touch the key.
void KEY_DOMAIN
