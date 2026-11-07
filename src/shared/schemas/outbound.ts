import { z } from 'zod'
import { noInput } from './credential'

export const outboundDraftInput = z.strictObject({
  from: z.string().min(1),
  to: z.array(z.string().min(1)).min(1),
  cc: z.array(z.string().min(1)).optional(),
  bcc: z.array(z.string().min(1)).optional(),
  subject: z.string(),
  text: z.string().optional(),
  html: z.string().optional(),
  inReplyTo: z.string().min(1).optional(),
  references: z.array(z.string().min(1)).optional(),
})

export const outboundSendInput = z.strictObject({
  id: z.string().min(1),
})

export const outboundListInput = z.strictObject({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
})

export const OUTBOUND_UNKNOWN_DECISIONS = ['resend', 'accept'] as const
export type OutboundUnknownDecision = (typeof OUTBOUND_UNKNOWN_DECISIONS)[number]

export const outboundResolveUnknownInput = z.strictObject({
  id: z.string().min(1),
  decision: z.enum(OUTBOUND_UNKNOWN_DECISIONS),
})

export const noOutboundInput = noInput

export type OutboundDraftInput = z.infer<typeof outboundDraftInput>
export type OutboundSendInput = z.infer<typeof outboundSendInput>
export type OutboundListInput = z.infer<typeof outboundListInput>
export type OutboundResolveUnknownInput = z.infer<typeof outboundResolveUnknownInput>
