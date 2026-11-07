import { AppErrorException } from '../../shared/errors'
import { mapProbeFailure } from './api-key-probe'

/** The SDK's error object shape, as much of it as the mapping reads. */
export interface SdkFailureLike {
  statusCode?: number | null | undefined
  name?: string | null | undefined
  message?: string | null | undefined
}

/**
 * Maps a failed Resend *API call* to the shared `AppErrorCode`
 * (`docs/v1-scope.md` §8) and returns the exception to throw.
 *
 * Returning the exception rather than throwing keeps this a pure function, so
 * the mapping is asserted directly in tests instead of through try/catch.
 *
 * It is built on {@link mapProbeFailure} — the connection-level shape of a
 * failure (statusCode null, 5xx, 429, 401) is the same everywhere, and two
 * tables that drift apart is how "429" stops reading as "稍后继续" in one place.
 * The domain-specific case added on top:
 *
 *  - a `validation_error` **other than 400** (measured: 403 for a duplicate
 *    domain, 422 for a malformed one) is a *request* problem, not a key problem.
 *    Passing it through the shared mapping would turn "已经注册过" into
 *    `AUTH_PERMISSION_DENIED` and send the user to audit key permissions. It
 *    becomes `INVALID_ARGUMENT`, with Resend's own words as the message so the
 *    form can show them verbatim.
 *
 * A 400 `validation_error` is **not** in that group: measured 2026-11-07, an
 * invalid API key answers exactly `{statusCode: 400, name: 'validation_error'}`.
 * It must keep going through `mapProbeFailure` so a revoked key reads as
 * `AUTH_INVALID` and raises the credential banner instead of blaming the domain.
 */
export function mapDomainFailure(error: SdkFailureLike): AppErrorException {
  const message =
    error.message !== null && error.message !== undefined && error.message.length > 0
      ? error.message
      : 'Resend rejected the request'

  // Measured 2026-11-07, three failures that all report `name: 'validation_error'`:
  //
  //   400  "API key is invalid"                    ← credential problem
  //   403  "… domain has been registered already." ← name problem
  //   422  'The domain "…" is invalid.'            ← name problem
  //
  // The name alone therefore cannot decide. A 400 stays on the shared mapping
  // (which returns AUTH_INVALID), and only the 403/422 name failures become
  // INVALID_ARGUMENT. Getting this backwards is what turns a revoked key into
  // "your domain name is wrong", or a duplicate domain into "check your key".
  if (error.name === 'validation_error' && error.statusCode !== 400) {
    return new AppErrorException('INVALID_ARGUMENT', message)
  }
  return mapProbeFailure(error.statusCode, error.message)
}
