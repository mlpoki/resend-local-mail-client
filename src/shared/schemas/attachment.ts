import { z } from 'zod'

export const attachmentDownloadInput = z.strictObject({
  attachmentId: z.string().min(1),
})

export const attachmentRevealInput = z.strictObject({
  attachmentId: z.string().min(1),
})

export type AttachmentDownloadInput = z.infer<typeof attachmentDownloadInput>
export type AttachmentRevealInput = z.infer<typeof attachmentRevealInput>
