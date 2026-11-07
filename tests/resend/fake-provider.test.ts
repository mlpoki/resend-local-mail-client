import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { runProviderContract } from './provider-contract.helper'

/**
 * The fake, held to the shared provider contract.
 *
 * A-08 asks for one suite that both implementations pass; the SDK adapter is
 * checked by the same expectations in `sdk-provider.test.ts`.
 */
runProviderContract('fake', {
  empty: () => createFakeProvider(),
  verified: () => createFakeProvider({ seed: [verifiedSeed()] }),
  // Injected failures are opt-in switches, not special-cased methods (A-08).
  rateLimited: () =>
    createFakeProvider({ failNext: { statusCode: 429, message: 'Too many requests' } }),
  stalled: () => createFakeProvider({ stallMs: 5_000, timeoutMs: 25 }),
  twoDomains: () => createFakeProvider({ seed: [verifiedSeed(), pendingSeed()] }),
})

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
