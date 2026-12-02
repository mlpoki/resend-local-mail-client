// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import Identities from './Identities.vue'
import type { Domain } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'

/**
 * The identity page, driven through the real component (C-02).
 *
 * The rules themselves are unit-tested in `identity-view.test.ts`; what this file
 * covers is the component wiring: an unavailable identity is identified in the list,
 * saving an edit goes through `identity.update` with
 * only the two editable fields, and that the address is present as text but not as an
 * input. Those are exactly the ways a correct rule can be attached to the wrong
 * element.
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

function domain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'd-1',
    resendDomainId: 'rd-1',
    name: 'example.com',
    status: 'verified',
    rawStatus: 'verified',
    region: null,
    createdAt: null,
    canSend: true,
    canReceive: true,
    records: null,
    lastCheckedAt: null,
    ...overrides,
  }
}

interface Harness {
  root: HTMLElement
  api: {
    list: ReturnType<typeof vi.fn>
    create: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    setDefault: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
    domains: ReturnType<typeof vi.fn>
  }
  query: (testid: string) => HTMLElement | null
  queryAll: (testid: string) => HTMLElement[]
  text: (testid: string) => string
  click: (testid: string) => Promise<void>
  setValue: (testid: string, value: string) => Promise<void>
  destroy: () => void
}

/**
 * Lets every queued microtask and Vue update settle.
 *
 * Several rounds, not one: `create` now awaits the write **and** the re-read that
 * follows it, so the number of awaits between a click and the rendered result grew.
 * A fixed two rounds passed the old shape and would silently under-wait the new one —
 * which is exactly how a "the button did nothing" test can look green.
 */
async function flush(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

/**
 * Mounts the page with a stubbed bridge.
 *
 * The module-level stores are reset first: they are deliberately singletons, so a
 * second test in the same file would otherwise inherit the first one's list.
 */
async function mount(options: {
  identities?: SenderIdentity[]
  domains?: Domain[]
  createError?: { code: 'INVALID_ARGUMENT'; message: string }
} = {}): Promise<Harness> {
  const rows = options.identities ?? [identity()]
  const domainRows = options.domains ?? [domain()]

  const list = vi.fn(async () => ({ ok: true as const, data: rows }))
  const create = vi.fn(async (input: unknown) => {
    const created = identity({ id: 'created', emailAddress: (input as { emailAddress: string }).emailAddress })
    // The store re-reads after a successful create, so the stub's list has to reflect
    // it — otherwise the page would see the row it just created disappear.
    rows.push(created)
    return { ok: true as const, data: created }
  })
  const update = vi.fn(async (input: unknown) => ({ ok: true as const, data: identity() }))
  const setDefault = vi.fn(async (input: unknown) => ({ ok: true as const, data: rows }))
  const remove = vi.fn(async (input: unknown) => {
    const id = (input as { id: string }).id
    return { ok: true as const, data: rows.filter((row) => row.id !== id) }
  })
  const domainList = vi.fn(async () => ({ ok: true as const, data: domainRows }))

  const api = {
    identity: { list, create, update, setDefault, delete: remove },
    domain: { list: domainList, create: vi.fn(), verify: vi.fn() },
    credential: { status: vi.fn(async () => ({ ok: true as const, data: { configured: true } })) },
  } as unknown as Api

  vi.stubGlobal('window', Object.assign(window, { api }))

  const storeModule = await import('../stores/identities')
  const domainStore = await import('../stores/domains')
  storeModule.resetIdentityStore()
  domainStore.resetDomainStore()

  // The page reads the shared domain store; priming it with `loaded = true` keeps
  // the page from firing its own domain refresh over the stub.
  await domainList()

  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({ render: () => h(Identities, { onOpenDomains: () => {} }) })
  app.mount(root)
  await flush()

  const query = (testid: string): HTMLElement | null => root.querySelector(`[data-testid="${testid}"]`)
  const queryAll = (testid: string): HTMLElement[] =>
    Array.from(root.querySelectorAll(`[data-testid="${testid}"]`))

  return {
    root,
    api: { list, create, update, setDefault, delete: remove, domains: domainList },
    query,
    queryAll,
    text: (testid) => query(testid)?.textContent?.trim() ?? '',
    async click(testid) {
      const element = query(testid)
      if (element === null) throw new Error(`no element ${testid}`)
      element.click()
      await flush()
    },
    async setValue(testid, value) {
      const element = query(testid) as HTMLInputElement | null
      if (element === null) throw new Error(`no element ${testid}`)
      element.value = value
      element.dispatchEvent(new Event('input'))
      await flush()
    },
    destroy() {
      app.unmount()
      root.remove()
    },
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('identity page · empty state', () => {
  it('tells a user with no domain to add one first', async () => {
    const harness = await mount({ identities: [], domains: [] })

    expect(harness.query('identities-empty')).not.toBeNull()
    expect(harness.text('identities-empty')).toContain('域名页')

    harness.destroy()
  })

  it('drops the prerequisite once a usable domain exists', async () => {
    const harness = await mount({ identities: [], domains: [domain()] })

    expect(harness.text('identities-empty')).not.toContain('先到域名页')

    harness.destroy()
  })

  it('does not promise sending when all configured domains are still pending', async () => {
    const harness = await mount({
      identities: [],
      domains: [domain({ status: 'pending_dns' })],
    })

    expect(harness.text('identities-empty')).toContain('验证')
    expect(harness.text('identities-empty')).not.toContain('已经可以用了')
    harness.destroy()
  })
})

describe('identity page · the unusable row', () => {
  it('updates From availability when the shared domain refresh finishes', async () => {
    const harness = await mount()
    const row = () => harness.root.querySelector('.row')
    expect(row()?.getAttribute('data-usable')).toBe('true')

    harness.api.domains.mockResolvedValueOnce({ ok: true, data: [domain({ status: 'failed' })] })
    harness.api.list.mockResolvedValueOnce({
      ok: true,
      data: [identity({ domainStatus: 'failed', usableForFrom: false })],
    })
    const { useDomains } = await import('../stores/domains')
    await useDomains().refresh()
    await flush()

    expect(row()?.getAttribute('data-usable')).toBe('false')
    expect(harness.text('unusable-notice')).toContain('验证失败')
    harness.destroy()
  })

  it('lists a pending identity as unavailable for From', async () => {
    const harness = await mount({
      identities: [identity({ id: 'bad', emailAddress: 'hi@pending.example', domainStatus: 'pending_dns', usableForFrom: false })],
      domains: [domain({ id: 'd-2', name: 'pending.example', status: 'pending_dns' })],
    })

    const row = harness.root.querySelector('.row[data-address="hi@pending.example"]')
    expect(row?.getAttribute('data-usable')).toBe('false')
    expect(row?.querySelector('.badge')?.textContent).toContain('域名未验证')
    expect(harness.text('unusable-notice')).toContain('验证')

    harness.destroy()
  })

  it('shows a verified sendable identity as available', async () => {
    const harness = await mount()

    expect(harness.root.querySelector('.row .badge')?.textContent).toContain('可发信')
    expect(harness.query('unusable-notice')).toBeNull()

    harness.destroy()
  })

  it('marks the default row and offers no promote button on it', async () => {
    const harness = await mount({
      identities: [identity({ isDefault: true }), identity({ id: 'id-2', emailAddress: 'b@example.com' })],
    })

    // One row is default, so exactly one "设为默认" remains — for the other row.
    expect(harness.queryAll('is-default')).toHaveLength(1)
    expect(harness.queryAll('set-default')).toHaveLength(1)

    harness.destroy()
  })

  it('promotes through identity.setDefault, not through update', async () => {
    const harness = await mount({
      identities: [identity({ isDefault: true }), identity({ id: 'id-2', emailAddress: 'b@example.com' })],
    })

    await harness.click('set-default')

    expect(harness.api.setDefault).toHaveBeenCalledWith({ id: 'id-2' })
    expect(harness.api.update).not.toHaveBeenCalled()

    harness.destroy()
  })
})

describe('identity page · editing', () => {
  it('shows the address as text, not as an editable input', async () => {
    // C-01: the address cannot change. A disabled input still reads as "try again
    // with different text"; text plus an explanation does not.
    const harness = await mount()
    await harness.click('edit-button')

    const form = harness.query('edit-form')
    expect(form).not.toBeNull()
    expect(harness.text('edit-address')).toContain('hello@example.com')
    expect(harness.text('edit-address')).toContain('不可改')
    // No input's value is the address — the two inputs are name and reply-to.
    const inputs = Array.from(form?.querySelectorAll('input') ?? []) as HTMLInputElement[]
    expect(inputs.map((input) => input.value)).not.toContain('hello@example.com')

    harness.destroy()
  })

  it('sends only displayName and replyTo, never the address', async () => {
    const harness = await mount()
    await harness.click('edit-button')
    await harness.setValue('edit-name', 'Hello Team')
    await harness.setValue('edit-reply-to', 'support@example.com')
    await harness.click('edit-save')

    expect(harness.api.update).toHaveBeenCalledTimes(1)
    const payload = harness.api.update.mock.calls[0]?.[0] as Record<string, unknown>
    expect(payload).toEqual({
      id: 'id-1',
      displayName: 'Hello Team',
      replyTo: 'support@example.com',
    })
    expect('emailAddress' in payload).toBe(false)

    harness.destroy()
  })

  it('disables Save until something changes', async () => {
    // C-01 refuses a no-op update, so the button must not offer one.
    const harness = await mount()
    await harness.click('edit-button')

    expect((harness.query('edit-save') as HTMLButtonElement).disabled).toBe(true)

    await harness.setValue('edit-name', 'Hello Team')
    expect((harness.query('edit-save') as HTMLButtonElement).disabled).toBe(false)

    harness.destroy()
  })

  it('clears a field with null rather than an empty string', async () => {
    const harness = await mount({ identities: [identity({ displayName: 'Old', replyTo: 'r@example.com' })] })
    await harness.click('edit-button')
    await harness.setValue('edit-name', '')
    await harness.click('edit-save')

    const payload = harness.api.update.mock.calls[0]?.[0] as Record<string, unknown>
    // `null` means "remove it"; `''` would store an empty string the column then has
    // to be read as "not set" anyway.
    expect(payload.displayName).toBeNull()

    harness.destroy()
  })

  it('closes the form after a successful save', async () => {
    const harness = await mount()
    await harness.click('edit-button')
    await harness.setValue('edit-name', 'Hello Team')
    await harness.click('edit-save')

    expect(harness.query('edit-form')).toBeNull()

    harness.destroy()
  })

  it('keeps a different edit open when the first save finishes', async () => {
    const first = identity()
    const second = identity({ id: 'id-2', emailAddress: 'second@example.com' })
    const harness = await mount({ identities: [first, second] })
    let finishSave!: () => void
    harness.api.update.mockImplementationOnce(
      () => new Promise((resolve) => {
        finishSave = () => resolve({ ok: true, data: { ...first, displayName: 'First edit' } })
      }),
    )

    await harness.click('edit-button')
    await harness.setValue('edit-name', 'First edit')
    await harness.click('edit-save')
    harness.queryAll('edit-button')[1]?.click()
    await flush()
    await harness.setValue('edit-name', 'Second draft')
    finishSave()
    await flush()

    expect(harness.text('edit-address')).toContain(second.emailAddress)
    expect((harness.query('edit-name') as HTMLInputElement | null)?.value).toBe('Second draft')
    harness.destroy()
  })

  it('keeps the form open and shows the message when the save fails', async () => {
    const harness = await mount()
    harness.api.update.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'DATABASE_ERROR', message: 'disk full' },
    })

    await harness.click('edit-button')
    await harness.setValue('edit-name', 'Hello Team')
    await harness.click('edit-save')

    expect(harness.query('edit-form')).not.toBeNull()
    expect(harness.text('edit-error')).toContain('disk full')

    harness.destroy()
  })
})

describe('identity page · creating', () => {
  it('refuses to submit an empty address', async () => {
    const harness = await mount()
    expect((harness.query('identity-create') as HTMLButtonElement).disabled).toBe(true)
    harness.destroy()
  })

  it('creates with the typed address and clears the form', async () => {
    const harness = await mount()
    await harness.setValue('identity-address', 'new@example.com')
    await harness.click('identity-create')

    expect(harness.api.create).toHaveBeenCalledWith(
      expect.objectContaining({ emailAddress: 'new@example.com' }),
    )
    expect((harness.query('identity-address') as HTMLInputElement).value).toBe('')
    harness.destroy()
  })

  it('warns while typing under an unverified domain, without blocking the submit', async () => {
    const harness = await mount({
      domains: [domain({ id: 'd-2', name: 'pending.example', status: 'pending_dns' })],
    })

    await harness.setValue('identity-address', 'hi@pending.example')

    expect(harness.text('address-warning')).toContain('可以保存')
    // Still submittable: C-01 saves it, and refusing here would be the page
    // overruling the service.
    expect((harness.query('identity-create') as HTMLButtonElement).disabled).toBe(false)

    harness.destroy()
  })

  it('warns that a domain is missing rather than submitting into a failure', async () => {
    const harness = await mount()
    await harness.setValue('identity-address', 'hi@unknown.test')
    expect(harness.text('address-warning')).toContain('unknown.test')
    harness.destroy()
  })

  it('marks the address field and shows §8 copy when the address is malformed', async () => {
    // §8: `INVALID_EMAIL` → "输入框内联错误". The message the main process sends is
    // already the right sentence, so the page has to
    // (a) render it beside the field and (b) put `aria-invalid` on that field and not
    // on the reply-to.
    const harness = await mount()
    harness.api.create.mockResolvedValueOnce({
      ok: false as const,
      error: {
        code: 'INVALID_EMAIL',
        message: '地址格式不对：hello 需要形如 hello@example.com',
      },
    })

    await harness.setValue('identity-address', 'hello')
    await harness.click('identity-create')

    expect(harness.text('create-error')).toContain('hello@example.com')
    // The field carries the invalid state, which is what "inline error" means.
    expect(harness.query('identity-address')?.getAttribute('aria-invalid')).toBe('true')

    harness.destroy()
  })

  it('shows the main process message when the address is already registered', async () => {
    const harness = await mount()
    harness.api.create.mockResolvedValueOnce({
      ok: false as const,
      error: {
        code: 'INVALID_ARGUMENT',
        message: '这个地址已经有发件身份了：hello@example.com。同一个地址只能登记一次。',
      },
    })

    await harness.setValue('identity-address', 'hello@example.com')
    await harness.click('identity-create')

    expect(harness.text('create-error')).toContain('hello@example.com')

    harness.destroy()
  })
})

describe('identity page · deleting', () => {
  it('shows inline confirmation with default warning and removes on confirm', async () => {
    const harness = await mount({
      identities: [
        identity({ id: 'id-def', emailAddress: 'def@example.com', isDefault: true }),
        identity({ id: 'id-other', emailAddress: 'other@example.com', isDefault: false }),
      ],
    })

    await harness.click('identity-delete-id-def')
    const confirmBox = harness.query('identity-delete-confirm-id-def')
    expect(confirmBox).not.toBeNull()
    expect(confirmBox?.textContent).toContain('这是当前默认发件身份，删除后需重新设置默认身份')

    await harness.click('identity-delete-cancel-id-def')
    expect(harness.query('identity-delete-confirm-id-def')).toBeNull()
    expect(harness.api.delete).not.toHaveBeenCalled()

    await harness.click('identity-delete-id-def')
    await harness.click('identity-delete-submit-id-def')
    expect(harness.api.delete).toHaveBeenCalledWith({ id: 'id-def' })
    expect(harness.root.querySelectorAll('.row')).toHaveLength(1)

    harness.destroy()
  })
})
