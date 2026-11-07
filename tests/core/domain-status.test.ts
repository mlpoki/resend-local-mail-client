import { describe, expect, it } from 'vitest'
import {
  DOMAIN_STATUSES,
  mapDomainStatus,
  mapRecordStatus,
  purposeOf,
} from '../../src/main/core/domain-status'
import { createFakeProvider } from '../../src/main/resend/fake-provider'

/**
 * The mapping between Resend's raw status strings and the internal
 * `DomainStatus` from `docs/v1-scope.md` §4.
 *
 * Every raw value below was observed on 2026-11-07 (`docs/spikes/domain-records.md`),
 * not inferred from documentation. The point of the mapping is that the UI can
 * switch on six stable states while the stored `rawStatus` stays available for
 * "show Resend's own words".
 */
describe('domain status mapping', () => {
  it('maps all six observed Resend values', () => {
    expect(mapDomainStatus('not_started')).toBe('not_configured')
    expect(mapDomainStatus('pending')).toBe('pending_dns')
    expect(mapDomainStatus('partially_verified')).toBe('verifying')
    expect(mapDomainStatus('verified')).toBe('verified')
    expect(mapDomainStatus('failed')).toBe('failed')
    expect(mapDomainStatus('partially_failed')).toBe('failed')
  })

  it('produces every internal status, so no branch is unreachable', () => {
    const produced = new Set(
      [
        'not_started',
        'pending',
        'partially_verified',
        'verified',
        'failed',
        'partially_failed',
        'something_new',
      ].map(mapDomainStatus),
    )
    // `unknown` only comes from the fallback; the other five from real values.
    expect([...produced].sort()).toEqual([...DOMAIN_STATUSES].sort())
  })

  it('falls back to unknown for a value this build does not know', () => {
    // Resend can add a status at any time; guessing "verified" there would put
    // an unusable domain in front of the user as working.
    expect(mapDomainStatus('suspended')).toBe('unknown')
    expect(mapDomainStatus('')).toBe('unknown')
    expect(mapDomainStatus(undefined)).toBe('unknown')
  })

  it('keeps Resend record statuses verbatim, with unknown as the fallback', () => {
    expect(mapRecordStatus('verified')).toBe('verified')
    expect(mapRecordStatus('pending')).toBe('pending')
    expect(mapRecordStatus('not_started')).toBe('not_started')
    expect(mapRecordStatus('failed')).toBe('failed')
    expect(mapRecordStatus('temporary_failure')).toBe('temporary_failure')
    expect(mapRecordStatus('weird')).toBe('unknown')
  })

  it('reads capabilities without inferring them from anything else', async () => {
    // A-09: can_send / can_receive come from capabilities.sending /
    // capabilities.receiving — never from whether a list happens to be empty or
    // from the DNS records. Asserted through the provider, which is where the
    // mapping actually happens (a standalone helper with no caller would prove
    // nothing about the app).
    const provider = createFakeProvider({
      seed: [
        // A domain with records, but neither capability enabled.
        {
          resendDomainId: 'rd-a',
          name: 'a.test',
          status: 'verified',
          canSend: false,
          canReceive: false,
          records: [
            { record: 'Receiving', type: 'MX', name: 'a', value: 'receive.example.test', priority: 10 },
          ],
        },
        // A domain with no records that can still receive.
        {
          resendDomainId: 'rd-b',
          name: 'b.test',
          status: 'verified',
          canSend: true,
          canReceive: true,
        },
      ],
    })
    const [a, b] = await provider.listDomains()
    expect(a?.canSend).toBe(false)
    expect(a?.canReceive).toBe(false)
    expect(b?.canSend).toBe(true)
    expect(b?.canReceive).toBe(true)
  })

  it('derives purpose from the two capabilities', () => {
    expect(purposeOf(true, true)).toBe('both')
    expect(purposeOf(true, false)).toBe('sending')
    expect(purposeOf(false, true)).toBe('receiving')
    // The column only allows sending/receiving/both. A domain with both
    // capabilities off is still closest to "sending" (Resend's default), and
    // `canSend`/`canReceive` remain the authoritative usability flags.
    expect(purposeOf(false, false)).toBe('sending')
  })
})
