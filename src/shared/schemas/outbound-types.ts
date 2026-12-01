export const OUTBOUND_STATUSES = [
  'draft',
  'sending',
  'accepted',
  'unknown',
  'failed',
] as const

export type OutboundStatus = (typeof OUTBOUND_STATUSES)[number]

export const RECIPIENT_KINDS = ['to', 'cc', 'bcc'] as const
export type RecipientKind = (typeof RECIPIENT_KINDS)[number]

export const MANUAL_ACCEPTED_ERROR_CODE = 'MANUAL_ACCEPTED' as const

export interface OutboundEmail {
  id: string
  resendEmailId: string | null
  fromAddress: string
  fromDisplayName: string | null
  replyTo: string | null
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  htmlBody: string | null
  textBody: string | null
  status: OutboundStatus
  idempotencyKey: string
  errorCode: string | null
  errorMessage: string | null
  inReplyTo: string | null
  references: string[]
  createdAt: string
  acceptedAt: string | null
  deliveredAt: string | null
}

export interface OutboundDraftResult {
  id: string
}

export interface OutboundSendResult {
  status: OutboundStatus
  resendEmailId: string | null
  errorCode: string | null
  errorMessage: string | null
}

export interface OutboundListPage {
  rows: OutboundEmail[]
  nextCursor: string | null
}

export interface OutboundResolveResult {
  id: string
  status: OutboundStatus
  sourceId?: string
}
