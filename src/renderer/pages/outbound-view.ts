import {
  MANUAL_ACCEPTED_ERROR_CODE,
  type OutboundEmail,
} from '../../shared/schemas/outbound-types'
import { receivedLabel } from '../components/mail-list-format'

export type OutboundDisplayStatusKind =
  | 'draft'
  | 'sending'
  | 'accepted'
  | 'manual_accepted'
  | 'unknown'
  | 'failed'

export interface OutboundStatusView {
  kind: OutboundDisplayStatusKind
  label: string
}

export function describeOutboundStatus(
  row: Pick<OutboundEmail, 'status' | 'errorCode'>,
): OutboundStatusView {
  switch (row.status) {
    case 'draft':
      return { kind: 'draft', label: '草稿' }
    case 'sending':
      return { kind: 'sending', label: '发送中' }
    case 'accepted':
      if (row.errorCode === MANUAL_ACCEPTED_ERROR_CODE) {
        return { kind: 'manual_accepted', label: '接受（人工确认）' }
      }
      return { kind: 'accepted', label: '已接受' }
    case 'unknown':
      return { kind: 'unknown', label: '结果未知' }
    case 'failed':
      return { kind: 'failed', label: '发送失败' }
  }
}

export function formatAcceptedTime(
  acceptedAt: string | null,
  now: Date = new Date(),
): string {
  if (acceptedAt === null || acceptedAt.length === 0) return '—'
  return receivedLabel(acceptedAt, now)
}

export function formatDeliveredTime(
  deliveredAt: string | null,
  now: Date = new Date(),
): string {
  if (deliveredAt === null || deliveredAt.length === 0) return '未知'
  return receivedLabel(deliveredAt, now)
}

export function formatRecipients(
  row: Pick<OutboundEmail, 'to' | 'cc' | 'bcc'>,
): string {
  const parts: string[] = []
  if (row.to.length > 0) parts.push(row.to.join(', '))
  if (row.cc.length > 0) parts.push(`抄送: ${row.cc.join(', ')}`)
  if (row.bcc.length > 0) parts.push(`密送: ${row.bcc.join(', ')}`)
  return parts.length > 0 ? parts.join(' · ') : '（无收件人）'
}

export function formatSenderAddress(
  row: Pick<OutboundEmail, 'fromAddress' | 'fromDisplayName'>,
): string {
  if (row.fromDisplayName !== null && row.fromDisplayName.trim().length > 0) {
    return `${row.fromDisplayName.trim()} <${row.fromAddress}>`
  }
  return row.fromAddress
}
