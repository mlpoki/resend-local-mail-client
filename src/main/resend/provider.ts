/**
 * The domain-facing half of `ResendProvider`.
 *
 * `docs/v1-implementation-spec.md` A-08 requires a local interface whose
 * implementation is the only place the SDK appears, and a fake that runs the
 * *same* contract tests as the real adapter. This file holds the interface plus
 * the shared expectations; `sdk-provider.ts` and `fake-provider.ts` implement it.
 *
 * Shapes here are deliberately provider-local, not SDK types: `DomainRecord` is
 * the shared one, so a business module never has to import from `resend`.
 */

import type { DomainRecord } from '../../shared/schemas/domain-types'

/**
 * One domain as a provider call returned it.
 *
 * `records` is `null` when the call does not carry DNS data. That distinction is
 * load-bearing: `domains.list` never returns records, so a refresh built on it
 * must not overwrite the snapshot captured by `getDomain`/`createDomain` with an
 * empty array.
 */
export interface ProviderDomain {
  resendDomainId: string
  name: string
  /** Raw Resend status string, unmapped. */
  status: string
  region: string | null
  createdAt: string | null
  /** From `capabilities.sending`. Never inferred (`docs/v1-implementation-spec.md` A-09). */
  canSend: boolean
  /** From `capabilities.receiving`. Never inferred. */
  canReceive: boolean
  records: DomainRecord[] | null
}

/** What `createDomain` should ask for. */
export interface CreateDomainRequest {
  name: string
  /**
   * Whether to request receiving capability at creation time.
   *
   * Measured 2026-11-07 (`docs/spikes/domain-records.md`): a domain created with
   * receiving disabled carries **no** `Receiving` MX record, so the page has no
   * MX to show. Requesting it up front puts the record in the create response.
   */
  receive: boolean
}

/**
 * The domain methods a business module may call.
 *
 * Four methods, not five: removal is deliberately absent because
 * `docs/v1-scope.md` §5 has no `domain.remove` channel, and adding a provider
 * method with no channel behind it would be dead weight (issue 11's cascade
 * requirement is about local deletions, not this ticket).
 */
export interface DomainProvider {
  listDomains(): Promise<ProviderDomain[]>
  createDomain(input: CreateDomainRequest): Promise<ProviderDomain>
  getDomain(resendDomainId: string): Promise<ProviderDomain>
  /** Asks Resend to re-check DNS. Returns the domain as it stands *after* the request. */
  verifyDomain(resendDomainId: string): Promise<ProviderDomain>
}
