import { z } from 'zod'

/** Channels without a payload validate as `undefined` so stray arguments fail. */
export const noInput = z.undefined()

export const credentialSetInput = z.strictObject({
  // Resend keys are `re_…`; an empty string is the only shape worth rejecting
  // here. Verification, not this regex, decides whether a key is real.
  apiKey: z.string().min(1),
})

export type CredentialSetInput = z.infer<typeof credentialSetInput>

/**
 * Response shapes for the three credential channels (`docs/v1-scope.md` §5).
 *
 * They live in `shared/` because both processes need them: the main process
 * produces them, the preload surface and renderer store consume them. Declaring
 * them on one side only is how the two drift apart.
 */
export interface CredentialStatus {
  configured: boolean
}

export interface CredentialSetResult {
  verified: boolean
}
