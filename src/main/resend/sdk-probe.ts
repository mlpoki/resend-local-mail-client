import { Resend } from 'resend'
import { createApiKeyProbe, type ApiKeyProbe, type ApiKeyProbeOptions } from './api-key-probe'

/**
 * The only place the Resend SDK is constructed (`docs/v1-implementation-spec.md`
 * A-08 asserts via grep that `from 'resend'` appears nowhere outside
 * `src/main/resend/`).
 *
 * Verification uses `domains.list()`: one cheap authenticated call that needs no
 * arguments and touches no mail data. It deliberately does not read the result
 * beyond checking for an error — the point is whether the key is accepted.
 * The probe's abort signal is forwarded so a timed-out verification also closes
 * the underlying request instead of leaving a socket to the API open.
 */
export function createSdkApiKeyProbe(options: ApiKeyProbeOptions = {}): ApiKeyProbe {
  return createApiKeyProbe(async (apiKey, callOptions) => {
    const client = new Resend(apiKey)
    const signal = callOptions?.signal
    const response = await client.domains.list({}, signal ? { signal } : {})
    return { error: response.error ?? null }
  }, options)
}
