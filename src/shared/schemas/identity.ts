import { z } from 'zod'
import { noInput } from './credential'

export const identityCreateInput = z.strictObject({
  emailAddress: z.email(),
  displayName: z.string().max(200).optional(),
  replyTo: z.email().optional(),
  isDefault: z.boolean().optional(),
})

export const identitySetDefaultInput = z.strictObject({
  id: z.string().min(1),
})

export const identityUpdateInput = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().max(200).optional(),
  replyTo: z.email().optional(),
})

export const identityListInput = noInput

export type IdentityCreateInput = z.infer<typeof identityCreateInput>
export type IdentitySetDefaultInput = z.infer<typeof identitySetDefaultInput>
export type IdentityUpdateInput = z.infer<typeof identityUpdateInput>
