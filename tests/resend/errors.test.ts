import { describe, expect, it } from 'vitest'
import { mapSendFailure, SendProviderError } from '../../src/main/resend/errors'

describe('send failure mapping (C-09)', () => {
  it('maps 401 and API-key 400 to AUTH_INVALID, and validation 400 to INVALID_ARGUMENT', () => {
    const e401 = mapSendFailure({ statusCode: 401, name: 'invalid_api_key', message: 'Invalid API key' })
    expect(e401).toBeInstanceOf(SendProviderError)
    expect(e401.code).toBe('AUTH_INVALID')
    expect(e401.disposition).toBe('terminal_failed')

    const e400Key = mapSendFailure({ statusCode: 400, name: 'validation_error', message: 'API key is invalid' })
    expect(e400Key.code).toBe('AUTH_INVALID')
    expect(e400Key.disposition).toBe('terminal_failed')

    const e400Param = mapSendFailure({ statusCode: 400, name: 'validation_error', message: 'Missing subject field' })
    expect(e400Param.code).toBe('INVALID_ARGUMENT')
    expect(e400Param.disposition).toBe('terminal_failed')
  })

  it('maps 403 to DOMAIN_NOT_VERIFIED, INVALID_ARGUMENT, or AUTH_PERMISSION_DENIED without retrying', () => {
    const unverified = mapSendFailure({
      statusCode: 403,
      name: 'validation_error',
      message: 'The example.com domain is not verified.',
    })
    expect(unverified.code).toBe('DOMAIN_NOT_VERIFIED')
    expect(unverified.disposition).toBe('terminal_failed')

    const validation = mapSendFailure({
      statusCode: 403,
      name: 'validation_error',
      message: 'You can only send testing emails to your own email address.',
    })
    expect(validation.code).toBe('INVALID_ARGUMENT')
    expect(validation.disposition).toBe('terminal_failed')

    const permission = mapSendFailure({
      statusCode: 403,
      name: 'restricted_api_key',
      message: 'This API key is restricted to only send emails from verified domains.',
    })
    expect(permission.code).toBe('AUTH_PERMISSION_DENIED')
    expect(permission.disposition).toBe('terminal_failed')
  })

  it('maps 422 to DOMAIN_NOT_VERIFIED or INVALID_ARGUMENT with terminal_failed disposition', () => {
    const unverified = mapSendFailure({
      statusCode: 422,
      name: 'validation_error',
      message: 'Domain is not verified',
    })
    expect(unverified.code).toBe('DOMAIN_NOT_VERIFIED')
    expect(unverified.disposition).toBe('terminal_failed')

    const badAddress = mapSendFailure({
      statusCode: 422,
      name: 'validation_error',
      message: 'Invalid `to` field.',
    })
    expect(badAddress.code).toBe('INVALID_ARGUMENT')
    expect(badAddress.disposition).toBe('terminal_failed')
  })

  it('maps 429 to RATE_LIMITED with unknown disposition (never auto-retry)', () => {
    const rate = mapSendFailure({
      statusCode: 429,
      name: 'rate_limit_exceeded',
      message: 'Too many requests',
    })
    expect(rate.code).toBe('RATE_LIMITED')
    expect(rate.disposition).toBe('unknown')
  })

  it('maps 5xx responses to UNKNOWN_ERROR with unknown disposition (never auto-retry)', () => {
    for (const statusCode of [500, 502, 503]) {
      const err = mapSendFailure({ statusCode, name: 'internal_server_error', message: 'Upstream error' })
      expect(err.code).toBe('UNKNOWN_ERROR')
      expect(err.disposition).toBe('unknown')
      expect(err.statusCode).toBe(statusCode)
    }
  })

  it('maps timeouts to NETWORK_ERROR with unknown disposition (ADR-0004)', () => {
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    expect(mapSendFailure(abortErr)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'unknown',
    })

    const etimedout = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
    expect(mapSendFailure(etimedout)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'unknown',
    })

    const undiciTimeout = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    })
    expect(mapSendFailure(undiciTimeout)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'unknown',
    })
  })

  it('maps ECONNREFUSED and DNS failures to NETWORK_ERROR with retryable_before_reach disposition', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
      code: 'ECONNREFUSED',
    })
    expect(mapSendFailure(refused)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'retryable_before_reach',
      transportCode: 'ECONNREFUSED',
    })

    const nestedRefused = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    })
    expect(mapSendFailure(nestedRefused)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'retryable_before_reach',
    })

    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.resend.com'), {
      code: 'ENOTFOUND',
    })
    expect(mapSendFailure(dns)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'retryable_before_reach',
      transportCode: 'ENOTFOUND',
    })

    const sdkRefused = {
      statusCode: null,
      name: 'application_error',
      message: 'Unable to fetch data. ECONNREFUSED 127.0.0.1:443',
    }
    expect(mapSendFailure(sdkRefused)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'retryable_before_reach',
    })
  })

  it('maps connection reset (ECONNRESET / EPIPE) to NETWORK_ERROR with unknown disposition', () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    expect(mapSendFailure(reset)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'unknown',
      transportCode: 'ECONNRESET',
    })

    const sdkOpaqueNull = {
      statusCode: null,
      name: 'application_error',
      message: 'Unable to fetch data. The request could not be resolved.',
    }
    expect(mapSendFailure(sdkOpaqueNull)).toMatchObject({
      code: 'NETWORK_ERROR',
      disposition: 'unknown',
    })
  })
})
