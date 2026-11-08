import { afterAll, describe, expect, it } from 'vitest'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import { runProviderContract } from './provider-contract.helper'
import {
  DOMAIN_RECORDS,
  PENDING_DOMAIN,
  VERIFIED_DOMAIN,
  startStub,
  type StubServer,
} from './sdk-stub'

/**
 * A-08's contract file: one suite, both providers.
 *
 * `docs/v1-implementation-spec.md` names this exact path and its acceptance
 * command is `pnpm vitest run tests/resend/contract.test.ts`. Keeping the two
 * providers in separate files made that command find nothing, so the specified
 * verification could not run — a tidy split that broke the spec.
 *
 * The shared expectations live in `provider-contract.helper.ts`, which is a
 * helper rather than a test so importing it registers nothing. Each provider is
 * wired in here once:
 *
 *  - **fake** — in memory, no I/O.
 *  - **sdk** — the real `Resend` client against a real loopback HTTP server
 *    (`sdk-stub.ts`) serving the payload shapes measured on 2026-11-07
 *    (`docs/spikes/domain-records.md`).
 *
 * On A-08's "无 Key 时 SDK 侧 skip": there is no key to be without. The adapter is
 * driven against a loopback stub, so the SDK side runs unconditionally instead of
 * skipping — that removes the branch rather than pretending to honour it.
 */

/** Every stub this file started, closed at the end. */
const servers: StubServer[] = []

async function stub(options: Parameters<typeof startStub>[0]): Promise<StubServer> {
  const started = await startStub(options)
  servers.push(started)
  return started
}

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()))
})

// ---------------------------------------------------------------- the fake

runProviderContract('fake', {
  empty: () => createFakeProvider(),
  verified: () => createFakeProvider({ seed: [verifiedSeed()] }),
  // Injected failures are opt-in switches, not special-cased methods (A-08).
  rateLimited: () =>
    createFakeProvider({ failNext: { statusCode: 429, message: 'Too many requests' } }),
  stalled: () => createFakeProvider({ stallMs: 5_000, timeoutMs: 25 }),
  twoDomains: () => createFakeProvider({ seed: [verifiedSeed(), pendingSeed()] }),
})

/** A, and the "重复返回" injection A-08 asks for: two seed rows sharing one id. */
describe('fake · duplicate results', () => {
  it('returns the same domain twice rather than de-duplicating behind the caller', async () => {
    // A-08 lists 重复返回 as an injectable condition. The fake must be able to
    // produce it, or a test of "does the repository collapse duplicates" cannot
    // be written at all.
    const provider = createFakeProvider({
      seed: [verifiedSeed(), verifiedSeed()],
      duplicateIds: true,
    })
    const domains = await provider.listDomains()
    expect(domains).toHaveLength(2)
    expect(domains[0]?.resendDomainId).toBe(domains[1]?.resendDomainId)
  })
})

// ----------------------------------------------------------------- the SDK

const emptyStub = await stub({ domains: [] })
const verifiedStub = await stub({ domains: [VERIFIED_DOMAIN] })
const rateLimitedStub = await stub({
  domains: [],
  force: {
    status: 429,
    body: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' },
  },
})
const stalledStub = await stub({ domains: [], hang: true })
const twoDomainsStub = await stub({ domains: [VERIFIED_DOMAIN, PENDING_DOMAIN] })

runProviderContract('sdk', {
  empty: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: emptyStub.baseUrl }),
  verified: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: verifiedStub.baseUrl }),
  rateLimited: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: rateLimitedStub.baseUrl }),
  stalled: () =>
    createSdkProvider({ apiKey: 're_TEST', baseUrl: stalledStub.baseUrl, timeoutMs: 60 }),
  twoDomains: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: twoDomainsStub.baseUrl }),
})

describe('sdk · create request shape', () => {
  it('asks Resend for receiving capability so the MX comes back immediately', async () => {
    const server = await stub({ domains: [] })
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: server.baseUrl })

    const created = await provider.createDomain({ name: 'fresh.example.test', receive: true })

    // The wire format is what matters, not the adapter's internal shape: only a
    // create that asks for receiving returns the MX (measured 2026-11-07).
    expect(server.created[0]).toMatchObject({
      name: 'fresh.example.test',
      capabilities: { sending: 'enabled', receiving: 'enabled' },
    })
    expect(created.canReceive).toBe(true)
    expect(created.records?.some((record) => record.record === 'Receiving')).toBe(true)
  })

  it('leaves receiving disabled when the caller did not ask for it', async () => {
    const server = await stub({ domains: [] })
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: server.baseUrl })

    const created = await provider.createDomain({ name: 'plain.example.test', receive: false })

    expect(server.created[0]).toMatchObject({ capabilities: { receiving: 'disabled' } })
    expect(created.canReceive).toBe(false)
    expect((created.records ?? []).some((record) => record.record === 'Receiving')).toBe(false)
  })
})

// ------------------------------------------------------------------ fixtures

/** A verified domain with both capabilities and a Receiving MX, for the fake. */
function verifiedSeed() {
  return {
    resendDomainId: 'rd-verified',
    name: 'verified.example.test',
    status: 'verified',
    canSend: true,
    canReceive: true,
    records: [
      {
        record: 'DKIM',
        type: 'TXT',
        name: 'resend._domainkey.verified',
        value: 'p=fixture',
        ttl: 'Auto',
        priority: null,
        rawStatus: 'verified',
        routingPolicy: null,
      },
      {
        record: 'Receiving',
        type: 'MX',
        name: 'verified',
        value: 'receive.example.test',
        ttl: 'Auto',
        priority: 10,
        rawStatus: 'verified',
        routingPolicy: null,
      },
    ],
  }
}

/** A domain still waiting on DNS, for the fake. */
function pendingSeed() {
  return {
    resendDomainId: 'rd-pending',
    name: 'pending.example.test',
    status: 'pending',
    canSend: false,
    canReceive: false,
    records: [
      {
        record: 'SPF',
        type: 'TXT',
        name: 'send.pending',
        value: 'v=spf1 include:example.test',
        ttl: 'Auto',
        priority: null,
        rawStatus: 'pending',
        routingPolicy: null,
      },
    ],
  }
}

void DOMAIN_RECORDS
