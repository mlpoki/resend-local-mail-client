import { z } from 'zod'

export const replyPrepareInput = z.strictObject({
  emailId: z.string().min(1),
})

export type ReplyPrepareInput = z.infer<typeof replyPrepareInput>
