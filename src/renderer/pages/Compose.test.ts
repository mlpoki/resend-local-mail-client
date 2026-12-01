// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import type { Domain } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import type { OutboundEmail } from '../../shared/schemas/outbound-types'
import type { ReplyPrepareResult } from '../../shared/schemas/reply-types'
import { resetDomainStore } from '../stores/domains'
import { resetIdentityStore } from '../stores/identities'
import { resetOutboundStore } from '../stores/outbound'
import Compose from './Compose.vue'

type Api = NonNullable<Window['api']>

function makeDomain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'dom-1',
    resendDomainId: 'rd-1',
    name: 'example.com',
    status: 'verified',
    rawStatus: 'verified',
    region: 'us-east-1',
    createdAt: '2026-12-01T00:00:00.000Z',
    canSend: true,
    canReceive: true,
    records: null,
    lastCheckedAt: null,
    ...overrides,
  }
}

function makeIdentity(overrides: Partial<SenderIdentity> = {}): SenderIdentity {
  return {
    id: 'id-1',
    domainId: 'dom-1',
    emailAddress: 'alice@example.com',
    displayName: 'Alice',
    replyTo: null,
    isDefault: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    domainName: 'example.com',
    domainStatus: 'verified',
    canSend: true,
    usableForFrom: true,
    ...overrides,
  }
}

function makePrepareResult(overrides: Partial<ReplyPrepareResult> = {}): ReplyPrepareResult {
  return {
    from: 'alice@example.com',
    fromSendable: true,
    fallbackTier: 'exact',
    fallbackReason: null,
    matchedRecipient: 'alice@example.com',
    to: ['bob@remote.test'],
    subject: 'Re: Hello',
    inReplyTo: '<msg-1@remote.test>',
    references: ['<msg-1@remote.test>'],
    threadUncertain: false,
    threadUncertainReason: null,
    ...overrides,
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const cleanups: Array<() => void> = []

beforeEach(() => {
  resetDomainStore()
  resetIdentityStore()
  resetOutboundStore()
})

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

interface MountOptions {
  domains?: Domain[]
  identities?: SenderIdentity[]
  replyEmailId?: string | null
  initialDraft?: OutboundEmail | null
  prepareResult?: ReplyPrepareResult
}

async function mountCompose(options: MountOptions = {}) {
  const domainList = vi.fn(async () => ({
    ok: true as const,
    data: options.domains ?? [makeDomain()],
  }))
  const identityList = vi.fn(async () => ({
    ok: true as const,
    data: options.identities ?? [makeIdentity()],
  }))
  const prepare = vi.fn(async () => ({
    ok: true as const,
    data: options.prepareResult ?? makePrepareResult(),
  }))
  const draft = vi.fn(async () => ({
    ok: true as const,
    data: { id: 'draft-1' },
  }))
  const send = vi.fn(async () => ({
    ok: true as const,
    data: { status: 'accepted' as const, resendEmailId: 're_1', errorCode: null, errorMessage: null },
  }))
  const list = vi.fn(async () => ({
    ok: true as const,
    data: { rows: [], nextCursor: null },
  }))

  const api = {
    domain: { list: domainList },
    identity: { list: identityList },
    reply: { prepare },
    outbound: { draft, send, list },
  } as unknown as Api

  vi.stubGlobal('window', Object.assign(window, { api }))

  const onClose = vi.fn()
  const onSent = vi.fn()
  const onOpenDomains = vi.fn()
  const root = document.createElement('div')
  document.body.appendChild(root)

  const app = createApp({
    render: () =>
      h(Compose, {
        replyEmailId: options.replyEmailId ?? null,
        initialDraft: options.initialDraft ?? null,
        onClose,
        onSent,
        onOpenDomains,
      }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })

  await flush()

  return {
    root,
    prepare,
    draft,
    send,
    onClose,
    onSent,
    onOpenDomains,
    query: <T extends HTMLElement = HTMLElement>(testid: string) =>
      root.querySelector<T>(`[data-testid="${testid}"]`),
  }
}

describe('Compose.vue (C-05 & C-06)', () => {
  it('shows exact, tier-2 and tier-3 fallback notices containing actual addresses', async () => {
    const exact = await mountCompose({
      replyEmailId: 'm1',
      prepareResult: makePrepareResult({
        from: 'support@example.com',
        fallbackTier: 'exact',
        matchedRecipient: 'support@example.com',
        fallbackReason: null,
      }),
    })
    expect(exact.query('from-fallback-notice')?.textContent).toContain('support@example.com')

    const tier2 = await mountCompose({
      replyEmailId: 'm2',
      prepareResult: makePrepareResult({
        from: 'hi@example.com',
        fallbackTier: 'same_root_domain',
        matchedRecipient: 'box@ml.example.com',
        fallbackReason: '原收件地址 box@ml.example.com 所在域名不可发信，已回退到同根域发件身份 hi@example.com。',
      }),
    })
    const tier2Notice = tier2.query('from-fallback-notice')?.textContent ?? ''
    expect(tier2Notice).toContain('box@ml.example.com')
    expect(tier2Notice).toContain('hi@example.com')

    const tier3 = await mountCompose({
      replyEmailId: 'm3',
      prepareResult: makePrepareResult({
        from: 'alice@example.com',
        fallbackTier: 'default',
        matchedRecipient: 'other@recv-only.net',
        fallbackReason: '原收件地址 other@recv-only.net 无可用同域发件身份，已回退到默认发件身份 alice@example.com。',
      }),
    })
    const tier3Notice = tier3.query('from-fallback-notice')?.textContent ?? ''
    expect(tier3Notice).toContain('other@recv-only.net')
    expect(tier3Notice).toContain('alice@example.com')
  })

  it('shows uncertain-thread notice and omits In-Reply-To / References when original message_id is absent', async () => {
    const view = await mountCompose({
      replyEmailId: 'm-no-id',
      prepareResult: makePrepareResult({
        inReplyTo: null,
        references: [],
        threadUncertain: true,
        threadUncertainReason: '原邮件缺少 Message-ID，回复将作为独立邮件发送，线程关系不确定。',
      }),
    })

    expect(view.query('thread-uncertain-notice')?.textContent).toContain('线程关系不确定')

    view.query<HTMLButtonElement>('compose-save-draft')?.click()
    await flush()

    expect(view.draft).toHaveBeenCalledTimes(1)
    const payload = (view.draft.mock.calls as unknown as [[Record<string, unknown>]])[0][0]
    expect(payload.inReplyTo).toBeUndefined()
    expect(payload.references).toBeUndefined()
  })

  it('renders inline errors for invalid To/CC/BCC addresses and blocks submission', async () => {
    const view = await mountCompose()

    const toInput = view.query<HTMLInputElement>('compose-to')!
    toInput.value = 'not-valid'
    toInput.dispatchEvent(new Event('input'))
    toInput.dispatchEvent(new Event('blur'))
    await flush()

    expect(view.query('compose-to-error')?.textContent).toContain('not-valid')
    expect(view.query<HTMLButtonElement>('compose-send')?.disabled).toBe(true)

    view.query<HTMLButtonElement>('compose-toggle-cc-bcc')?.click()
    await flush()

    const ccInput = view.query<HTMLInputElement>('compose-cc')!
    ccInput.value = 'bad-cc'
    ccInput.dispatchEvent(new Event('input'))
    await flush()
    expect(view.query('compose-cc-error')?.textContent).toContain('bad-cc')

    const bccInput = view.query<HTMLInputElement>('compose-bcc')!
    bccInput.value = 'bad-bcc'
    bccInput.dispatchEvent(new Event('input'))
    await flush()
    expect(view.query('compose-bcc-error')?.textContent).toContain('bad-bcc')

    view.query<HTMLButtonElement>('compose-save-draft')?.click()
    await flush()
    expect(view.draft).not.toHaveBeenCalled()
  })

  it('disables Send with reason when selected From domain cannot send or is unverified', async () => {
    const view = await mountCompose({
      domains: [makeDomain({ name: 'pending.example.com', canSend: false, status: 'pending_dns' })],
      identities: [
        makeIdentity({
          emailAddress: 'alice@pending.example.com',
          domainName: 'pending.example.com',
          domainStatus: 'pending_dns',
          canSend: false,
          usableForFrom: false,
        }),
      ],
    })

    const toInput = view.query<HTMLInputElement>('compose-to')!
    toInput.value = 'bob@remote.test'
    toInput.dispatchEvent(new Event('input'))
    await flush()

    expect(view.query('compose-domain-blocked')?.textContent).toContain('pending.example.com')
    expect(view.query<HTMLButtonElement>('compose-send')?.disabled).toBe(true)

    view.query<HTMLButtonElement>('compose-go-domains')?.click()
    await flush()
    expect(view.onOpenDomains).toHaveBeenCalledTimes(1)
  })

  it('keeps Send enabled for Catch-all reply when domains failed to load remotely', async () => {
    const domainList = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'AUTH_INVALID' as const, message: 'No key' },
    }))
    const identityList = vi.fn(async () => ({
      ok: true as const,
      data: [],
    }))
    const prepare = vi.fn(async () => ({
      ok: true as const,
      data: makePrepareResult({
        from: 'catchall@send.example.com',
        fromSendable: true,
        fallbackTier: 'exact',
      }),
    }))
    const api = {
      domain: { list: domainList },
      identity: { list: identityList },
      reply: { prepare },
      outbound: { draft: vi.fn(), send: vi.fn(), list: vi.fn() },
    } as unknown as Api
    vi.stubGlobal('window', Object.assign(window, { api }))

    const root = document.createElement('div')
    document.body.appendChild(root)
    const app = createApp({
      render: () => h(Compose, { replyEmailId: 'm-catchall' }),
    })
    app.mount(root)
    cleanups.push(() => {
      app.unmount()
      root.remove()
    })
    await flush()

    expect(root.querySelector('[data-testid="compose-domain-blocked"]')).toBeNull()
    expect(root.querySelector<HTMLButtonElement>('[data-testid="compose-send"]')?.disabled).toBe(false)
  })

  it('keeps preview and submitted draft payload identical', async () => {
    const view = await mountCompose()

    const toInput = view.query<HTMLInputElement>('compose-to')!
    toInput.value = 'bob@remote.test'
    toInput.dispatchEvent(new Event('input'))

    const subjectInput = view.query<HTMLInputElement>('compose-subject')!
    subjectInput.value = 'Preview parity'
    subjectInput.dispatchEvent(new Event('input'))

    const editorContent = view.query<HTMLElement>('compose-editor-content')
    expect(editorContent).not.toBeNull()
    editorContent!.innerHTML = '<p>Hello <strong>Tiptap</strong> <a href="https://example.com">link</a></p>'
    editorContent!.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()

    view.query<HTMLButtonElement>('compose-toggle-preview')?.click()
    await flush()

    const previewEl = view.query('compose-preview')
    const previewTextEl = view.query('compose-preview-text')
    expect(previewEl).not.toBeNull()
    const previewHtml = previewEl?.getAttribute('data-serialized-html') ?? ''
    const previewText = previewTextEl?.textContent ?? ''

    view.query<HTMLButtonElement>('compose-send')?.click()
    await flush()

    expect(view.draft).toHaveBeenCalledTimes(1)
    const payload = (view.draft.mock.calls as unknown as [[{ html?: string; text?: string }]])[0][0]
    expect(payload.html).toBe(previewHtml)
    expect(payload.text).toBe(previewText)
    expect(view.send).toHaveBeenCalledWith({ id: 'draft-1' })
    expect(view.onSent).toHaveBeenCalledTimes(1)
  })

  it('prefills an existing draft and preserves its id on save', async () => {
    const view = await mountCompose({
      initialDraft: {
        id: 'existing-draft-9',
        resendEmailId: null,
        fromAddress: 'alice@example.com',
        fromDisplayName: 'Alice',
        replyTo: null,
        to: ['bob@remote.test'],
        cc: ['carol@remote.test'],
        bcc: [],
        subject: 'Saved subject',
        htmlBody: '<p>Saved body</p>',
        textBody: 'Saved body',
        status: 'draft',
        idempotencyKey: 'send:existing-draft-9',
        errorCode: null,
        errorMessage: null,
        inReplyTo: null,
        references: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        acceptedAt: null,
        deliveredAt: null,
      },
    })

    expect(view.query<HTMLInputElement>('compose-to')?.value).toBe('bob@remote.test')
    expect(view.query<HTMLInputElement>('compose-cc')?.value).toBe('carol@remote.test')
    expect(view.query<HTMLInputElement>('compose-subject')?.value).toBe('Saved subject')

    view.query<HTMLButtonElement>('compose-save-draft')?.click()
    await flush()

    expect(view.draft).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'existing-draft-9',
        from: 'alice@example.com',
        to: ['bob@remote.test'],
        cc: ['carol@remote.test'],
        subject: 'Saved subject',
      }),
    )
  })
})
