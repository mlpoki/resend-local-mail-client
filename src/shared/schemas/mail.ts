import { z } from 'zod'

export const MAIL_FOLDERS = ['inbox', 'unread', 'archived', 'starred', 'trash'] as const
export type MailFolder = (typeof MAIL_FOLDERS)[number]

export const mailListInput = z.strictObject({
  folder: z.enum(MAIL_FOLDERS),
  address: z.string().min(1).optional(),
  query: z.string().optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
})

export const mailGetInput = z.strictObject({
  id: z.string().min(1),
})

export const mailPermanentDeleteInput = mailGetInput
export type MailPermanentDeleteInput = z.infer<typeof mailPermanentDeleteInput>
export interface MailPermanentDeleteOutput {
  filesDeleted: number
}

export const mailSetFlagsInput = z.strictObject({
  id: z.string().min(1),
  isRead: z.boolean().optional(),
  isStarred: z.boolean().optional(),
  isArchived: z.boolean().optional(),
})

export type MailListInput = z.infer<typeof mailListInput>
export type MailGetInput = z.infer<typeof mailGetInput>
export type MailSetFlagsInput = z.infer<typeof mailSetFlagsInput>
