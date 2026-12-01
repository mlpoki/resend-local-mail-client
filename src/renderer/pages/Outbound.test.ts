// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import type { OutboundEmail } from '../../shared/schemas/outbound-types'
import { resetOutboundStore } from '../stores/outbound'
import Outbound from './Outbound.vue'

type Api = NonNullable<Window['api']>

function makeRow(overrides: Partial<OutboundEmail> = {}): OutboundEmail {
  return {
    id: 'row-1',
    resendEmailId: null,
    fromAddress: 'alice@example.com',
    fromDisplayName: 'Alice',
    replyTo: null,
    to: ['bob@example.com'],
    cc: [],
    bcc: [],
    subject: 'Subject',
    htmlBody: null,
    textBody: 'Body',
    status: 'draft',
    idempotencyKey: 'send:row-1',
    errorCode: null,
    errorMessage: null,
    inReplyTo: null,
    references: [],
    createdAt: '2026-12-01T10:00:00.000Z',
    acceptedAt: null,
    deliveredAt: null,
    ...overrides,
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const cleanups: Array<() => void> = []

beforeEach(() => {
  resetOutboundStore()
})

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  vi.unstubAllGlobals()
})

async function mountOutbound(rows: OutboundEmail[]) {
  const list = vi.fn(async () => ({
    ok: true as const,
    data: { rows, nextCursor: null },
  }))
  const resolveUnknown = vi.fn(async () => ({
    ok: true as const,
    data: undefined,
  }))
  const api = { outbound: { list, resolveUnknown } } as unknown as Api
  vi.stubGlobal('window', Object.assign(window, { api }))

  const onOpenDraft = vi.fn()
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () => h(Outbound, { onOpenDraft }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })

  await flush()

  return {
    root,
    list,
    resolveUnknown,
    onOpenDraft,
    rowFor: (id: string) =>
      root.querySelector<HTMLElement>(`[data-testid="outbound-row"][data-outbound-id="${id}"]`),
  }
}

describe('Outbound.vue (C-08)', () => {
  it('renders all status variants, separates accepted/delivered columns, and distinguishes manual acceptance', async () => {
    const { rowFor } = await mountOutbound([
      makeRow({ id: 'r-draft', status: 'draft', subject: 'Draft mail' }),
      makeRow({ id: 'r-sending', status: 'sending', subject: 'Sending mail' }),
      makeRow({
        id: 'r-accepted',
        status: 'accepted',
        resendEmailId: 're_123',
        acceptedAt: '2026-12-01T10:01:00.000Z',
        deliveredAt: null,
        subject: 'Real accepted',
      }),
      makeRow({
        id: 'r-manual',
        status: 'accepted',
        resendEmailId: null,
        errorCode: 'MANUAL_ACCEPTED',
        acceptedAt: '2026-12-01T10:02:00.000Z',
        deliveredAt: null,
        subject: 'Manual accepted',
      }),
      makeRow({
        id: 'r-unknown',
        status: 'unknown',
        errorCode: 'NETWORK_ERROR',
        errorMessage: 'Timeout',
        subject: 'Unknown mail',
      }),
      makeRow({
        id: 'r-failed',
        status: 'failed',
        errorCode: 'INVALID_ARGUMENT',
        errorMessage: 'Bad recipient',
        subject: 'Failed mail',
      }),
    ])

    expect(rowFor('r-draft')?.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe('草稿')
    expect(rowFor('r-sending')?.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe('发送中')

    const acceptedRow = rowFor('r-accepted')!
    expect(acceptedRow.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe('已接受')
    expect(acceptedRow.querySelector('[data-testid="outbound-accepted-at"]')?.textContent).not.toContain('未知')
    expect(acceptedRow.querySelector('[data-testid="outbound-delivered-at"]')?.textContent).toContain('未知')

    const manualRow = rowFor('r-manual')!
    expect(manualRow.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe(
      '接受（人工确认）',
    )

    const unknownRow = rowFor('r-unknown')!
    expect(unknownRow.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe('结果未知')
    expect(unknownRow.querySelector('[data-testid="outbound-action-resend"]')).not.toBeNull()
    expect(unknownRow.querySelector('[data-testid="outbound-action-accept"]')).not.toBeNull()

    const failedRow = rowFor('r-failed')!
    expect(failedRow.querySelector('[data-testid="outbound-status"]')?.textContent?.trim()).toBe('发送失败')
    expect(failedRow.querySelector('[data-testid="outbound-error"]')?.textContent).toContain('Bad recipient')
  })

  it('requires secondary confirmation before calling resolveUnknown for both actions', async () => {
    const { rowFor, resolveUnknown } = await mountOutbound([
      makeRow({ id: 'r-unk', status: 'unknown', errorCode: 'NETWORK_ERROR', errorMessage: 'Timeout' }),
    ])

    const row = rowFor('r-unk')!
    row.querySelector<HTMLButtonElement>('[data-testid="outbound-action-accept"]')?.click()
    await flush()

    // Not called until confirmed
    expect(resolveUnknown).not.toHaveBeenCalled()
    expect(row.querySelector('[data-testid="outbound-confirm-dialog"]')).not.toBeNull()

    // Canceling closes dialog without invoking IPC
    row.querySelector<HTMLButtonElement>('[data-testid="outbound-confirm-cancel"]')?.click()
    await flush()
    expect(resolveUnknown).not.toHaveBeenCalled()
    expect(row.querySelector('[data-testid="outbound-confirm-dialog"]')).toBeNull()

    // Trigger resend and confirm
    row.querySelector<HTMLButtonElement>('[data-testid="outbound-action-resend"]')?.click()
    await flush()
    row.querySelector<HTMLButtonElement>('[data-testid="outbound-confirm-submit"]')?.click()
    await flush()

    expect(resolveUnknown).toHaveBeenCalledWith({
      id: 'r-unk',
      decision: 'resend',
      confirmed: true,
    })
  })

  it('emits open-draft when clicking resume on a draft row', async () => {
    const { rowFor, onOpenDraft } = await mountOutbound([
      makeRow({ id: 'r-draft-1', status: 'draft' }),
    ])
    rowFor('r-draft-1')?.querySelector<HTMLButtonElement>('[data-testid="outbound-resume-draft"]')?.click()
    await flush()
    expect(onOpenDraft).toHaveBeenCalledWith({ id: 'r-draft-1' })
  })
})
