import { z } from 'zod'
import { noInput } from './credential'

export const syncRunInput = z.strictObject({
  full: z.boolean().optional(),
})

export const syncStatusInput = noInput

export type SyncRunInput = z.infer<typeof syncRunInput>
