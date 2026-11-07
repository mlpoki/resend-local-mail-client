import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import {
  createApiKeyProbe,
  mapProbeFailure,
  type ProbeCall,
  type ProbeOutcome,
} from '../../src/main/resend/api-key-probe'

function failureOf(statusCode: number | null | undefined, message?: string): ProbeOutcome {
  return { error: message === undefined ? { statusCode } : { statusCode, message } }
}

const accepted: ProbeOutcome = { error: null }

/** Runs the probe and returns the thrown `AppErrorException`, failing the test if none. */
async function codeOf(
  call: ProbeCall,
  options?: Parameters<typeof createApiKeyProbe>[1],
): Promise<string> {
  try {
    await createApiKeyProbe(call, options).verify('re_TEST')
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected the probe to throw')
}

describe('API key probe', () => {
  it('resolves when the API accepts the key', async () => {
    await expect(createApiKeyProbe(async () => accepted).verify('re_TEST')).resolves.toBeUndefined()
  })

  // Measured 2026-11-07: a revoked key gets 400 validation_error, not 401.
  it('treats a 400 and a 401 as AUTH_INVALID', async () => {
    expect(await codeOf(async () => failureOf(400, 'API key is invalid'))).toBe('AUTH_INVALID')
    expect(await codeOf(async () => failureOf(401, 'API key is invalid'))).toBe('AUTH_INVALID')
  })

  it('maps a 403 to AUTH_PERMISSION_DENIED and a 429 to RATE_LIMITED', async () => {
    expect(await codeOf(async () => failureOf(403, 'restricted key'))).toBe('AUTH_PERMISSION_DENIED')
    expect(await codeOf(async () => failureOf(429, 'too many requests'))).toBe('RATE_LIMITED')
  })

  it('maps 5xx to UNKNOWN_ERROR so the server never reads as a bad key or a bad network', async () => {
    // A 5xx is Resend's problem. Calling it NETWORK_ERROR would send the user
    // to check their connection; calling it AUTH_INVALID would make them rotate
    // a working key. UNKNOWN_ERROR asks for the log instead.
    expect(await codeOf(async () => failureOf(503, 'upstream down'))).toBe('UNKNOWN_ERROR')
  })

  it('maps the SDK transport error (statusCode null) to NETWORK_ERROR', async () => {
    // The SDK swallows a failed fetch into a resolved error object instead of
    // rejecting. Measured 2026-11-07: `{ statusCode: null, name:
    // 'application_error', message: 'Unable to fetch data…' }`. Without this
    // mapping an outage reads as UNKNOWN_ERROR and sends the user after logs
    // instead of after their connection.
    expect(
      await codeOf(async () =>
        failureOf(null, 'Unable to fetch data. The request could not be resolved.'),
      ),
    ).toBe('NETWORK_ERROR')
    // A null status without a message still means "request never completed",
    // and the detail must not claim the key was rejected.
    let thrown: AppErrorException | null = null
    try {
      await createApiKeyProbe(async () => failureOf(null)).verify('re_TEST')
    } catch (error) {
      thrown = error as AppErrorException
    }
    expect(thrown?.code).toBe('NETWORK_ERROR')
    expect(thrown?.message).toBe('Could not reach Resend')
  })

  it('maps a rejected call to NETWORK_ERROR, never to AUTH_INVALID', async () => {
    const offline: ProbeCall = async () => {
      const error = new Error('fetch failed')
      error.name = 'TypeError'
      throw error
    }
    // A user on a flaky connection must not be told to rotate a good key.
    expect(await codeOf(offline)).toBe('NETWORK_ERROR')

    const refused: ProbeCall = async () => {
      const error = new Error('connect ECONNREFUSED') as Error & { code: string }
      error.code = 'ECONNREFUSED'
      throw error
    }
    expect(await codeOf(refused)).toBe('NETWORK_ERROR')
  })

  it('does not call an unlisted 4xx an authentication failure', async () => {
    // §8 reserves AUTH_INVALID for 无效/被撤销. A 404/422 is a request problem,
    // and reporting it as AUTH_INVALID would send the user to rotate a good key.
    expect(await codeOf(async () => failureOf(404, 'not found'))).toBe('UNKNOWN_ERROR')
    expect(await codeOf(async () => failureOf(422, 'unprocessable'))).toBe('UNKNOWN_ERROR')
  })

  it('bounds a hanging verification with a timeout', async () => {
    // §8 lists 超时 under NETWORK_ERROR. Without a bound the onboarding button
    // stays "verifying" forever on a black-holed connection. The test timeout is
    // shortened so the assertion does not depend on the production 10s bound.
    const never: ProbeCall = () => new Promise<ProbeOutcome>(() => {})
    const started = Date.now()
    const code = await codeOf(never, { timeoutMs: 50 })
    expect(code).toBe('NETWORK_ERROR')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('passes the SDK error message through so the user sees Resend own words', () => {
    const mapped = mapProbeFailure(400, 'API key is invalid')
    expect(mapped.message).toBe('API key is invalid')
    expect(mapProbeFailure(400, undefined).message).toBe('Resend rejected the API key')
    // An empty message is treated like a missing one.
    expect(mapProbeFailure(400, '').message).toBe('Resend rejected the API key')
  })

  it('hands the key only to the injected call', async () => {
    const call = vi.fn<ProbeCall>(async () => accepted)
    await createApiKeyProbe(call).verify('re_TEST')
    expect(call).toHaveBeenCalledWith('re_TEST', { signal: expect.any(AbortSignal) })
  })
})
