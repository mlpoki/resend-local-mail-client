import { describe, expect, it } from 'vitest'
import {
  describeOutboundStatus,
  formatAcceptedTime,
  formatDeliveredTime,
  formatRecipients,
  formatSenderAddress,
} from './outbound-view'

describe('outbound-view (C-08)', () => {
  it('distinguishes all five statuses plus manual_accepted with distinct copy', () => {
    expect(describeOutboundStatus({ status: 'draft', errorCode: null })).toEqual({
      kind: 'draft',
      label: '草稿',
    })
    expect(describeOutboundStatus({ status: 'sending', errorCode: null })).toEqual({
      kind: 'sending',
      label: '发送中',
    })
    expect(describeOutboundStatus({ status: 'accepted', errorCode: null })).toEqual({
      kind: 'accepted',
      label: '已接受',
    })
    expect(describeOutboundStatus({ status: 'accepted', errorCode: 'MANUAL_ACCEPTED' })).toEqual({
      kind: 'manual_accepted',
      label: '接受（人工确认）',
    })
    expect(describeOutboundStatus({ status: 'unknown', errorCode: 'NETWORK_ERROR' })).toEqual({
      kind: 'unknown',
      label: '结果未知',
    })
    expect(describeOutboundStatus({ status: 'failed', errorCode: 'INVALID_ARGUMENT' })).toEqual({
      kind: 'failed',
      label: '发送失败',
    })
  })

  it('shows 未知 for missing deliveredAt and formats acceptedAt separately', () => {
    const now = new Date('2026-12-01T12:00:00.000Z')
    expect(formatDeliveredTime(null, now)).toBe('未知')
    expect(formatAcceptedTime(null, now)).toBe('—')
    expect(formatAcceptedTime('2026-12-01T11:59:30.000Z', now)).toBe('刚刚')
    expect(formatDeliveredTime('2026-12-01T11:59:45.000Z', now)).toBe('刚刚')
  })

  it('formats recipients and sender display name', () => {
    expect(
      formatRecipients({
        to: ['bob@example.com'],
        cc: ['carol@example.com'],
        bcc: ['dave@example.com'],
      }),
    ).toBe('bob@example.com · 抄送: carol@example.com · 密送: dave@example.com')

    expect(
      formatSenderAddress({ fromAddress: 'alice@example.com', fromDisplayName: 'Alice' }),
    ).toBe('Alice <alice@example.com>')
    expect(
      formatSenderAddress({ fromAddress: 'alice@example.com', fromDisplayName: null }),
    ).toBe('alice@example.com')
  })
})
