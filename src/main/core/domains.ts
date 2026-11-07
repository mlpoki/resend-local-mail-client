import { AppErrorException } from '../../shared/errors'
import type { Domain } from '../../shared/schemas/domain-types'
import type { DomainRepository } from '../db/domains.repo'
import type { DomainProvider } from '../resend/provider'
import { recordQuietly, type AuditEntry, type AuditWriter } from './audit'

/**
 * The three `domain.*` channels from `docs/v1-scope.md` §5, as one module
 * (A-09: "实现域名列表/创建/手动验证三条通道，落库并映射为内部 DomainStatus").
 *
 * It sits between the provider and the repository and holds the few decisions
 * that belong to neither:
 *
 *  - `list` refreshes from Resend, and because `domains.list` carries no DNS
 *    records, the repository keeps the snapshot it already has (see
 *    `domains.repo.ts`). That is why `list` can be called often.
 *  - `create` asks for receiving capability at creation time, so the create
 *    response already contains the MX record the user needs to copy
 *    (measured 2026-11-07: with receiving disabled Resend returns no MX at all).
 *  - `verify` re-reads the domain after asking Resend to check DNS, so the reply
 *    is the post-request truth rather than an optimistic guess. A verification
 *    that has not propagated yet is still a *successful* call — DNS propagation
 *    is not an error (issue 01 measured pending → verified within a minute).
 *
 * Every write is audited (§7.9).
 */
export interface DomainServiceDeps {
  /**
   * The provider, or a function returning one.
   *
   * A function exists because the real provider needs the API key, and the key
   * can be replaced or cleared while the app runs: resolving it per call means a
   * newly saved key is used immediately, instead of the one present at startup.
   * Tests pass a plain provider.
   */
  provider: DomainProvider | (() => Promise<DomainProvider>)
  repository: DomainRepository
  /** Writes `audit_logs` rows for create/verify. Optional so unit tests can omit it. */
  audit?: AuditWriter | undefined
  logger?: { warn(fields: { module?: string; operation: string; message?: string }): void } | undefined
}

/** What `domain.create` takes after validation. */
export interface CreateDomainCommand {
  name: string
}

export interface DomainService {
  list(): Promise<Domain[]>
  create(command: CreateDomainCommand): Promise<Domain>
  verify(id: string): Promise<Domain>
}

/** Normalises a domain name the way the API does: trimmed, lower case, no scheme. */
export function normaliseDomainName(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * Rejects a name that cannot be a domain before the API is called.
 *
 * This is *not* a re-implementation of Resend's rules — measured 2026-11-07, it
 * rejects `not a domain` and `no-tld` with a 422 and its own message, which the
 * form shows verbatim. This check only catches what the user cannot mean
 * (empty, a URL, whitespace) so an obvious typo does not cost a round trip.
 */
export function assertPlausibleDomainName(name: string): void {
  if (name.length === 0) {
    throw new AppErrorException('INVALID_ARGUMENT', '请输入域名，例如 example.com')
  }
  if (/^[a-z]+:\/\//i.test(name)) {
    throw new AppErrorException('INVALID_ARGUMENT', '只填域名本身，不要带 https:// 或路径')
  }
  if (/\s/.test(name)) {
    throw new AppErrorException('INVALID_ARGUMENT', '域名里不能有空格')
  }
}

export function createDomainService(deps: DomainServiceDeps): DomainService {
  const { repository, audit, logger } = deps

  /** Resolves the provider for this call; a plain object is returned as-is. */
  async function providerOf(): Promise<DomainProvider> {
    return typeof deps.provider === 'function' ? deps.provider() : deps.provider
  }

  function auditAction(entry: AuditEntry): void {
    const failure = recordQuietly(audit, entry)
    if (failure !== null) {
      logger?.warn({
        module: 'audit',
        operation: entry.action,
        message: `Could not write the audit row: ${failure}`,
      })
    }
  }

  return {
    async list() {
      const provider = await providerOf()
      const domains = await provider.listDomains()
      // Upsert, do not replace: a domain that disappeared in Resend is kept
      // locally, because sender identities and mail reference it. §5 has no
      // removal channel in this ticket, so deleting rows here would break
      // foreign keys for no user-visible benefit.
      return domains.map((domain) => repository.upsert(domain))
    },

    async create(command) {
      const name = normaliseDomainName(command.name)
      assertPlausibleDomainName(name)

      const provider = await providerOf()
      let created
      try {
        // Receiving is requested up front: measured 2026-11-07, a create that
        // does not ask for it returns no Receiving MX, leaving the page with
        // nothing to show the user.
        created = await provider.createDomain({ name, receive: true })
      } catch (error) {
        auditAction({
          action: 'domain.create',
          actor: 'user',
          target: name,
          result: 'failed',
        })
        throw error
      }

      const stored = repository.upsert(created)
      auditAction({ action: 'domain.create', actor: 'user', target: name, result: 'ok' })
      return stored
    },

    async verify(id) {
      const existing = repository.findById(id)
      if (existing === null) {
        throw new AppErrorException(
          'INVALID_ARGUMENT',
          '这个域名不在本地列表里，请先刷新域名列表',
        )
      }

      const provider = await providerOf()
      let verified
      try {
        verified = await provider.verifyDomain(existing.resendDomainId)
      } catch (error) {
        auditAction({
          action: 'domain.verify',
          actor: 'user',
          target: existing.name,
          result: 'failed',
        })
        throw error
      }

      const stored = repository.upsert(verified)
      auditAction({ action: 'domain.verify', actor: 'user', target: existing.name, result: 'ok' })
      return stored
    },
  }
}
