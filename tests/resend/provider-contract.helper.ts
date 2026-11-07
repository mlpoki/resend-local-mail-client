import { describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import type { DomainProvider } from '../../src/main/resend/provider'

/**
 * The one domain-provider contract both implementations must satisfy.
 *
 * A-08 requires "用同一组契约用例跑 Fake 与 SDK 适配… FakeProvider 可注入超时、429、
 * 重复返回". This module holds that suite; `fake-provider.test.ts` and
 * `sdk-provider.test.ts` each register it against their own implementation, so a
 * behaviour only one of them got right cannot hide behind the other.
 *
 * It is a helper module, not a test file: tests import it, so it must never
 * register anything at import time.
 */

export interface ProviderContract {
  /** A provider with no domains on the account. */
  empty(): DomainProvider
  /** A provider with one verified domain offering both sending and receiving. */
  verified(): DomainProvider
  /** A provider whose next call fails with a 429. */
  rateLimited(): ProviderDomainCalls
  /** A provider that never answers within its own timeout. */
  stalled(): DomainProvider
  /** A provider listing two domains. */
  twoDomains(): DomainProvider
}

type ProviderDomainCalls = DomainProvider

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected the call to reject with an AppErrorException')
}

/** Registers every contract case under one labelled `describe`. */
export function runProviderContract(providerName: string, contract: ProviderContract): void {
  describe(`${providerName} · domain provider contract`, () => {
    it('lists an empty account as an empty array', async () => {
      await expect(contract.empty().listDomains()).resolves.toEqual([])
    })

    it('maps capabilities from the API, not from anything else', async () => {
      const domains = await contract.verified().listDomains()
      expect(domains).toHaveLength(1)
      expect(domains[0]?.canSend).toBe(true)
      expect(domains[0]?.canReceive).toBe(true)
      expect(domains[0]?.status).toBe('verified')
    })

    it('reports list() without DNS records, because that call does not carry them', async () => {
      // The snapshot rule only works if "this response had no records" is
      // distinguishable from "the domain has no records".
      const domains = await contract.verified().listDomains()
      expect(domains[0]?.records).toBeNull()
    })

    it('returns DNS records from getDomain', async () => {
      const provider = contract.verified()
      const [listed] = await provider.listDomains()
      if (listed === undefined) throw new Error('fixture returned no domain')
      const detail = await provider.getDomain(listed.resendDomainId)
      const records = detail.records ?? []
      expect(records.length).toBeGreaterThan(0)
      for (const record of records) {
        // Every field the page renders must survive the adapter.
        expect(typeof record.record).toBe('string')
        expect(typeof record.type).toBe('string')
        expect(typeof record.name).toBe('string')
        expect(typeof record.value).toBe('string')
      }
    })

    it('creates a domain with receiving requested and returns its MX immediately', async () => {
      const created = await contract.empty().createDomain({ name: 'new.example.test', receive: true })
      expect(created.name).toBe('new.example.test')
      expect(created.resendDomainId.length).toBeGreaterThan(0)
      // Measured 2026-11-07: only a create that asks for receiving returns the
      // Receiving MX in its own response.
      expect(created.records ?? []).toEqual(
        expect.arrayContaining([expect.objectContaining({ record: 'Receiving', type: 'MX' })]),
      )
      expect(created.canReceive).toBe(true)
    })

    it('returns no Receiving record when receiving was not requested', async () => {
      // This shape is what forces A-10's copy: with receiving off there is no MX
      // host to print, so the page explains instead of inventing one.
      const created = await contract.empty().createDomain({ name: 'plain.example.test', receive: false })
      expect(created.canReceive).toBe(false)
      expect((created.records ?? []).some((record) => record.record === 'Receiving')).toBe(false)
    })

    it('verifies a domain and reports the state after the request', async () => {
      const provider = contract.verified()
      const [listed] = await provider.listDomains()
      if (listed === undefined) throw new Error('fixture returned no domain')
      const verified = await provider.verifyDomain(listed.resendDomainId)
      expect(verified.resendDomainId).toBe(listed.resendDomainId)
      expect(Array.isArray(verified.records)).toBe(true)
    })

    it('rejects an unknown domain id with a typed error, not an empty object', async () => {
      expect(await codeOf(contract.verified().getDomain('does-not-exist'))).toBe('UNKNOWN_ERROR')
    })

    it('maps a 429 to RATE_LIMITED', async () => {
      expect(await codeOf(contract.rateLimited().listDomains())).toBe('RATE_LIMITED')
    })

    it('maps a stalled call to NETWORK_ERROR within its own bound', async () => {
      expect(await codeOf(contract.stalled().listDomains())).toBe('NETWORK_ERROR')
    })

    it('returns every domain from a paginated list', async () => {
      const domains = await contract.twoDomains().listDomains()
      expect(domains).toHaveLength(2)
      expect(new Set(domains.map((domain) => domain.resendDomainId)).size).toBe(2)
    })
  })
}
