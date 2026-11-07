import { describe, expect, it } from 'vitest'

import { mapDomainFailure } from '../../src/main/resend/domain-errors'

/**
 * Error mapping for domain calls. Every case below is a status code measured on
 * 2026-11-07 (`spikes/domain-error-shapes.ts`, `spikes/domain-name-validation.ts`),
 * not taken from documentation.
 *
 * The distinction that matters: a *name* problem must not read as a *key*
 * problem. Sending a user to rotate a working API key because their domain name
 * was already registered is the kind of confidently wrong advice `docs/v1-scope.md`
 * §8 exists to prevent.
 */
/** Convenience: the mapped code for one SDK failure shape. */
function codeOf(error: Parameters<typeof mapDomainFailure>[0]): string {
  return mapDomainFailure(error).code
}

describe('domain failure mapping', () => {
  it('maps Resend validation_error (403/422) to INVALID_ARGUMENT', () => {
    // Measured: a duplicate domain answers 403 validation_error, a malformed one
    // answers 422 validation_error. Both are request problems.
    expect(
      codeOf({ statusCode: 403, name: 'validation_error', message: 'The example.test domain has been registered already.' }),
    ).toBe('INVALID_ARGUMENT')
    expect(
      codeOf({ statusCode: 422, name: 'validation_error', message: 'The domain "not a domain" is invalid.' }),
    ).toBe('INVALID_ARGUMENT')
  })

  it('does not map a duplicate-domain 403 to AUTH_PERMISSION_DENIED', () => {
    // This is the regression the shared probe mapping would have introduced:
    // 403 means "permission" for auth, but "validation" here.
    expect(
      codeOf({ statusCode: 403, name: 'validation_error', message: 'already registered' }),
    ).not.toBe('AUTH_PERMISSION_DENIED')
  })

  it('keeps a 400 validation_error on the credential path', () => {
    // Measured 2026-11-08: an invalid key answers exactly
    // `{statusCode: 400, name: 'validation_error', message: 'API key is invalid'}`.
    // `name` alone cannot decide the mapping — 400 means "key", 403/422 mean
    // "the name you asked for". Treating this as INVALID_ARGUMENT would tell a
    // user with a revoked key to fix their domain name.
    expect(
      codeOf({ statusCode: 400, name: 'validation_error', message: 'API key is invalid' }),
    ).toBe('AUTH_INVALID')
  })

  it('maps a 404 not_found to UNKNOWN_ERROR', () => {
    // A stale local row: the domain was removed in the dashboard. §8 has no
    // dedicated code, and guessing a domain state would be worse than asking
    // for the log.
    expect(codeOf({ statusCode: 404, name: 'not_found', message: 'Domain not found' })).toBe(
      'UNKNOWN_ERROR',
    )
  })

  it('keeps the connection-level mappings from the shared probe', () => {
    expect(codeOf({ statusCode: 401, name: 'invalid_api_key', message: 'invalid' })).toBe('AUTH_INVALID')
    expect(codeOf({ statusCode: 429, name: 'rate_limit_exceeded', message: 'slow down' })).toBe(
      'RATE_LIMITED',
    )
    expect(codeOf({ statusCode: 500, name: 'internal_server_error', message: 'boom' })).toBe(
      'UNKNOWN_ERROR',
    )
    // Transport failure: the SDK's own shape for "request never completed".
    expect(codeOf({ statusCode: null, name: 'application_error', message: 'Unable to fetch data.' })).toBe(
      'NETWORK_ERROR',
    )
  })

  it('passes Resend own words through, because the page shows them verbatim', () => {
    // A-10: 验证失败展示 Resend 原文.
    const message = 'The example.test domain has been registered already.'
    expect(
      mapDomainFailure({ statusCode: 403, name: 'validation_error', message }).message,
    ).toBe(message)
  })

  it('substitutes a readable message when Resend sends none', () => {
    expect(
      mapDomainFailure({ statusCode: 422, name: 'validation_error', message: null }).message,
    ).toBe('Resend rejected the request')
  })
})
