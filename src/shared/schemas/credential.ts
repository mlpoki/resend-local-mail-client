import { z } from 'zod'

/** Channels without a payload validate as `undefined` so stray arguments fail. */
export const noInput = z.undefined()

export const credentialSetInput = z.strictObject({
  apiKey: z.string().min(1),
})

export type CredentialSetInput = z.infer<typeof credentialSetInput>
