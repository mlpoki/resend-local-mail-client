import { z } from 'zod'

export const syncRunInput = z.strictObject({
  full: z.boolean().optional(),
})

export type SyncRunInput = z.infer<typeof syncRunInput>
