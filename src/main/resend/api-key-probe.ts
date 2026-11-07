import { AppErrorException } from '../../shared/errors'

/**
 * Verifies an API key by making one cheap authenticated call.
 *
 * `docs/v1-scope.md` §5 has `credential.set` return `{ verified }`, so a key is
 * only stored after the API has accepted it. The check lives under
 * `src/main/resend/` because that is the only place the SDK may be imported
 * (`docs/v1-implementation-spec.md` A-08).
 */
export interface ApiKeyProbe {
  /** Resolves when the key is accepted; throws an `AppErrorException` otherwise. */
  verify(apiKey: string): Promise<void>
}

/** The subset of the SDK response this module inspects. */
export interface ProbeOutcome {
  /** Set when the call failed. */
  error: {
    statusCode?: number | null | undefined
    message?: string | null | undefined
    name?: string | null | undefined
  } | null
}

/** Injectable call so the mapping is unit-testable without the network. */
export type ProbeCall = (apiKey: string) => Promise<ProbeOutcome>

/**
 * Maps a failed Resend call to the user-visible error code from
 * `docs/v1-scope.md` §8.
 *
 * Resend answers a revoked or malformed key with `400 validation_error`, not
 * `401` (measured 2026-11-07 against `api.resend.com`), so 400 is treated as an
 * authentication failure here rather than a generic error.
 */
export function mapProbeFailure(
  statusCode: number | null | undefined,
  message: string | null | undefined,
): AppErrorException {
  const detail = message !== undefined && message !== null && message.length > 0 ? message : 'Resend rejected the API key'
  const code = statusCode ?? undefined
  if (code === 401 || code === 400) {
    return new AppErrorException('AUTH_INVALID', detail)
  }
  if (code === 403) {
    return new AppErrorException('AUTH_PERMISSION_DENIED', detail)
  }
  if (code === 429) {
    return new AppErrorException('RATE_LIMITED', detail)
  }
  if (code === undefined || code >= 500) {
    return new AppErrorException('NETWORK_ERROR', detail)
  }
  return new AppErrorException('AUTH_INVALID', detail)
}

/** True for failures that are about the network, not about the key. */
function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as Error & { code?: unknown }).code
  return (
    error.name === 'TypeError' ||
    error.name === 'AbortError' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET'
  )
}

/**
 * Builds the probe over an injected call. A rejected promise (DNS failure, no
 * route, timeout) must surface as `NETWORK_ERROR`, never as `AUTH_INVALID` —
 * otherwise a user on a flaky connection is told their key is wrong and may
 * rotate a perfectly good key.
 */
export function createApiKeyProbe(call: ProbeCall): ApiKeyProbe {
  return {
    async verify(apiKey) {
      let outcome: ProbeOutcome
      try {
        outcome = await call(apiKey)
      } catch (error) {
        if (isTransportFailure(error)) {
          throw new AppErrorException(
            'NETWORK_ERROR',
            'Could not reach Resend. Check the connection and try again.',
          )
        }
        throw new AppErrorException(
          'UNKNOWN_ERROR',
          `Verification failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (outcome.error !== null && outcome.error !== undefined) {
        throw mapProbeFailure(outcome.error.statusCode, outcome.error.message)
      }
    },
  }
}
