import { describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { mapDomainFailure } from '../../src/main/resend/domain-errors'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * What a given API answer *means*, pinned against measured responses.
 *
 * A-08 requires one contract suite for both providers. The contract suite covers
 * observable behaviour on success; this file covers the failure cases, because
 * they are where the two implementations had genuinely drifted: the fake derived
 * an error code from `statusCode` alone, while the adapter mapped
 * `validation_error` to `INVALID_ARGUMENT`. A page test built on the fake then
 * asserted a copy no user would ever see.
 *
 * **Where the real weight sits:** the `expected` literals below are transcribed
 * from measured API responses (`docs/spikes/domain-records.md` §5–§7,
 * `spikes/domain-error-shapes.ts`), so `realCode === expected` is the assertion
 * that can catch a wrong mapping. The `fakeCode === realCode` line is now
 * tautological — the fake delegates to the same `mapDomainFailure` — and is kept
 * only as a guard that the delegation itself is not bypassed.
 *
 * The cases: a duplicate name, a malformed name, an invalid key and a rate limit.
 * Note that the first three all report `name: 'validation_error'`; only the status
 * code separates "your key is revoked" from "that domain name is taken".
 */

/** The four recorded failure shapes, as Resend returns them. */
const RECORDED_FAILURES = [
  {
    label: 'duplicate domain',
    statusCode: 403,
    name: 'validation_error',
    message: 'The example.test domain has been registered already.',
    expected: 'INVALID_ARGUMENT',
  },
  {
    label: 'malformed domain',
    statusCode: 422,
    name: 'validation_error',
    message: 'The domain "no-tld" is invalid. Please try again.',
    expected: 'INVALID_ARGUMENT',
  },
  {
    label: 'invalid api key',
    statusCode: 400,
    name: 'validation_error',
    message: 'API key is invalid',
    expected: 'AUTH_INVALID',
  },
  {
    label: 'rate limited',
    statusCode: 429,
    name: 'rate_limit_exceeded',
    message: 'Too many requests',
    expected: 'RATE_LIMITED',
  },
] as const

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected a typed failure')
}

/** One throwaway HTTP server that answers every request with `failure`. */
async function serverAnswering(failure: {
  statusCode: number
  name: string
  message: string
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((_request, response: ServerResponse) => {
    const payload = JSON.stringify(failure)
    response.writeHead(failure.statusCode, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    })
    response.end(payload)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}

describe('failure mapping agrees between fake and adapter', () => {
  for (const recorded of RECORDED_FAILURES) {
    it(`maps a ${recorded.label} to ${recorded.expected} in both providers`, async () => {
      const stub = await serverAnswering(recorded)
      try {
        const realCode = await codeOf(
          createSdkProvider({ apiKey: 're_TEST', baseUrl: stub.baseUrl }).listDomains(),
        )
        const fakeCode = await codeOf(
          createFakeProvider({
            failNext: {
              statusCode: recorded.statusCode,
              name: recorded.name,
              message: recorded.message,
            },
          }).listDomains(),
        )

        expect(realCode).toBe(recorded.expected)
        // The assertion that would have caught the original drift.
        expect(fakeCode).toBe(realCode)
      } finally {
        await stub.close()
      }
    })
  }

  it('passes the API message through in both providers', () => {
    // The page shows this text verbatim (A-10), so paraphrasing in one path and
    // not the other would give two different explanations of one failure.
    const message = 'The example.test domain has been registered already.'
    expect(
      mapDomainFailure({ statusCode: 403, name: 'validation_error', message }).message,
    ).toBe(message)
  })
})

describe('purpose column', () => {
  it('summarises the capabilities without ever claiming a capability that is off', async () => {
    // §4 constrains `purpose` to three values for four states, so "both off" has
    // to fall back to something. The rule that *is* enforceable: `both` requires
    // both flags on, and `receiving` requires receiving on. Only the `sending`
    // fallback is lossy, and `canSend`/`canReceive` stay authoritative.
    const { purposeOf } = await import('../../src/main/core/domain-status')
    expect(purposeOf(true, true)).toBe('both')
    expect(purposeOf(false, true)).toBe('receiving')

    const combinations: Array<[boolean, boolean]> = [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ]
    for (const [canSend, canReceive] of combinations) {
      const purpose = purposeOf(canSend, canReceive)
      if (purpose === 'both') expect(canSend && canReceive).toBe(true)
      if (purpose === 'receiving') expect(canReceive).toBe(true)
    }
  })

  it('records both-off without pretending the domain can send', async () => {
    // The lossy case, pinned explicitly so the limitation is a decision on record
    // rather than a surprise. The row still stores `can_send = 0`.
    const { purposeOf } = await import('../../src/main/core/domain-status')
    expect(purposeOf(false, false)).toBe('sending')
  })
})
