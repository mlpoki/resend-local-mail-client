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

/**
 * How long verification may take before it is reported as a timeout.
 *
 * `docs/v1-scope.md` §8 lists 超时 under `NETWORK_ERROR`, and onboarding has no
 * cancel button: without a bound the form would sit on "正在验证…" indefinitely
 * when a connection is black-holed. Ten seconds is far above a healthy Resend
 * round trip (measured well under one second) while still bounded.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000

export interface ApiKeyProbeOptions {
  /** Overrides {@link DEFAULT_PROBE_TIMEOUT_MS}; tests use a small value. */
  timeoutMs?: number
}

/** Cancellation handle passed to the injectable call. */
export interface ProbeCallOptions {
  signal?: AbortSignal
}

/**
 * Injectable call so the mapping is unit-testable without the network. It
 * receives an `AbortSignal` so the real SDK call can be cancelled on timeout.
 */
export type ProbeCall = (
  apiKey: string,
  options?: ProbeCallOptions,
) => Promise<ProbeOutcome>

/**
 * Maps a failed Resend call to the user-visible error code from
 * `docs/v1-scope.md` §8.
 *
 * Two mappings are deliberately narrow, because guessing here produces
 * confidently wrong advice:
 *  - Resend answers a revoked or malformed key with `400 validation_error`
 *    rather than `401` (measured 2026-11-07 against `api.resend.com`), so 400 is
 *    treated as an authentication failure.
 *  - A 5xx is the server's problem, not the key's and not the user's network, so
 *    it must not read as either. It falls through to `UNKNOWN_ERROR`, whose copy
 *    asks for the log rather than telling someone to rotate a working key.
 */
export function mapProbeFailure(
  statusCode: number | null | undefined,
  message: string | null | undefined,
): AppErrorException {
  // The SDK does not reject when the request fails: it resolves with an error
  // object whose statusCode is null. That covers both an unreachable network
  // and a reachable response whose body it could not parse, because its outer
  // catch does not keep the cause. The dominant case by far is connectivity, and
  // `NETWORK_ERROR` copy explicitly says the key may still be fine; the old
  // `UNKNOWN_ERROR` fallback instead sent users after logs. Measured
  // 2026-11-07 during the acceptance run: one request resolved this way.
  if (statusCode === null) {
    return new AppErrorException(
      'NETWORK_ERROR',
      message !== undefined && message !== null && message.length > 0
        ? message
        : 'Could not reach Resend',
    )
  }

  const detail =
    message !== undefined && message !== null && message.length > 0
      ? message
      : 'Resend rejected the API key'
  const httpStatus = statusCode

  if (httpStatus === 401 || httpStatus === 400) {
    return new AppErrorException('AUTH_INVALID', detail)
  }
  if (httpStatus === 403) {
    return new AppErrorException('AUTH_PERMISSION_DENIED', detail)
  }
  if (httpStatus === 429) {
    return new AppErrorException('RATE_LIMITED', detail)
  }
  // Unlisted 4xx are request problems, not credential problems. Reporting them
  // as AUTH_INVALID would make the user rotate a key that was never at fault.
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
    return new AppErrorException('UNKNOWN_ERROR', detail)
  }
  return new AppErrorException('UNKNOWN_ERROR', detail)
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
    code === 'ECONNRESET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  )
}

/**
 * Builds the probe over an injected call. A rejected promise (DNS failure, no
 * route, timeout) must surface as `NETWORK_ERROR`, never as `AUTH_INVALID` —
 * otherwise a user on a flaky connection is told their key is wrong and may
 * rotate a perfectly good key.
 *
 * The timeout is enforced twice, deliberately: the signal cancels the real HTTP
 * request so no socket stays open, and `Promise.race` bounds an injected call
 * that ignores its signal. The latter is what makes the guarantee testable.
 */
export function createApiKeyProbe(
  call: ProbeCall,
  options: ApiKeyProbeOptions = {},
): ApiKeyProbe {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  return {
    async verify(apiKey) {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let outcome: ProbeOutcome
      try {
        outcome = await Promise.race([
          call(apiKey, { signal: controller.signal }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort()
              reject(
                new AppErrorException(
                  'NETWORK_ERROR',
                  'Resend did not respond in time. Check the connection and try again.',
                ),
              )
            }, timeoutMs)
            timer.unref?.()
          }),
        ])
      } catch (error) {
        // The timeout already carries a typed code; every other cause still has
        // to be classified so a network problem never reads as a bad key.
        if (error instanceof AppErrorException) throw error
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
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (outcome.error !== null && outcome.error !== undefined) {
        throw mapProbeFailure(outcome.error.statusCode, outcome.error.message)
      }
    },
  }
}
