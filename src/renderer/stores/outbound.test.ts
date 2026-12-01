// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundEmail } from '../../shared/schemas/outbound-types'
import { resetOutboundStore, useOutbound } from './outbound'

type Api = NonNullable<Window['api']>

function sampleRow(overrides: Partial<OutboundEmail> = {}): OutboundEmail {
  return {
    id: 'out-1',
    resendEmailId: null,
    fromAddress: 'alice@example.com',
    fromDisplayName: 'Alice',
    replyTo: null,
    to: ['bob@example.com'],
    cc: [],
    bcc: [],
    subject: 'Test subject',
    htmlBody: null,
    textBody: 'Body',
    status: 'unknown',
    idempotencyKey: 'send:out-1',
    errorCode: 'NETWORK_ERROR',
    errorMessage: 'Timeout',
    inReplyTo: null,
    references: [],
    createdAt: '2026-12-01T10:00:00.000Z',
    acceptedAt: null,
    deliveredAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  resetOutboundStore()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('outbound store', () => {
  it('loads pages and appends on loadMore', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { rows: [sampleRow({ id: 'out-1' })], nextCursor: 'cur-1' },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { rows: [sampleRow({ id: 'out-2' })], nextCursor: null },
      })

    const api = {
      outbound: { list, resolveUnknown: vi.fn() },
    } as unknown as Api
    vi.stubGlobal('window', Object.assign(window, { api }))

    const store = useOutbound()
    await store.refresh()
    expect(store.rows.value.map((r) => r.id)).toEqual(['out-1'])
    expect(store.nextCursor.value).toBe('cur-1')

    await store.loadMore()
    expect(store.rows.value.map((r) => r.id)).toEqual(['out-1', 'out-2'])
    expect(store.nextCursor.value).toBeNull()
    expect(list).toHaveBeenNthCalledWith(2, { cursor: 'cur-1' })
  })

  it('calls resolveUnknown with confirmed: true and refreshes list', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          rows: [sampleRow({ id: 'out-1', status: 'accepted', errorCode: 'MANUAL_ACCEPTED' })],
          nextCursor: null,
        },
      })
    const resolveUnknown = vi.fn(async () => ({
      ok: true as const,
      data: undefined,
    }))
    const api = {
      outbound: { list, resolveUnknown },
    } as unknown as Api
    vi.stubGlobal('window', Object.assign(window, { api }))

    const store = useOutbound()
    const ok = await store.resolveUnknown('out-1', 'accept')
    expect(ok).toBe(true)
    expect(resolveUnknown).toHaveBeenCalledWith({
      id: 'out-1',
      decision: 'accept',
      confirmed: true,
    })
    expect(store.rows.value[0]?.errorCode).toBe('MANUAL_ACCEPTED')
  })
})
