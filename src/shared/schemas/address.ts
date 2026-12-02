import { z } from 'zod'
import { noInput } from './credential'

export const addressListInput = noInput

export const addressSetPreferenceInput = z
  .strictObject({
    address: z.string().trim().min(1),
    pinned: z.boolean().optional(),
    hidden: z.boolean().optional(),
  })
  .refine((v) => v.pinned !== undefined || v.hidden !== undefined, {
    message: 'At least one of pinned or hidden must be provided',
  })

export type AddressListInput = z.infer<typeof addressListInput>
export type AddressSetPreferenceInput = z.infer<typeof addressSetPreferenceInput>
