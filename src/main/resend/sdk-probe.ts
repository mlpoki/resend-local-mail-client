import { Resend } from 'resend'
import { createApiKeyProbe, type ApiKeyProbe } from './api-key-probe'

/**
 * The only place the Resend SDK is constructed (`docs/v1-implementation-spec.md`
 * A-08 asserts via grep that `from 'resend'` appears nowhere outside
 * `src/main/resend/`).
 *
 * Verification uses `domains.list()`: one cheap authenticated call that needs no
 * arguments and touches no mail data. It deliberately does not read the result
 * beyond checking for an error — the point is whether the key is accepted.
 */
export function createSdkApiKeyProbe(): ApiKeyProbe {
  return createApiKeyProbe(async (apiKey) => {
    const client = new Resend(apiKey)
    const response = await client.domains.list()
    return { error: response.error ?? null }
  })
}
