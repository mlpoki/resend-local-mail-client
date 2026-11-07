import { AppErrorException } from '../../shared/errors'
import { mapDomainFailure, type SdkFailureLike } from './domain-errors'
import { mapRecordStatus } from '../core/domain-status'
import type { DomainRecord } from '../../shared/schemas/domain-types'
import type {
  CreateDomainRequest,
  DomainProvider,
  ProviderDomain,
} from './provider'

/**
 * In-memory provider for tests.
 *
 * It exists so business logic (the domain repository, the page's states) can be
 * exercised without the network, and it is held to the *same* contract suite as
 * the SDK adapter (`tests/resend/fake-provider.test.ts`). That is why it models
 * the awkward parts too — the list call that carries no records, the create that
 * only returns an MX when receiving was requested — rather than just the happy
 * path.
 *
 * Injected failures follow A-08: timeout, 429 and duplicate-ish results are
 * switches, not special-cased methods.
 *
 * **Errors are not re-implemented here.** `failNext` takes the API's own error
 * shape and runs it through the production `mapDomainFailure`. That is deliberate:
 * an earlier version had its own status-code table, so a duplicate domain mapped
 * to `AUTH_PERMISSION_DENIED` under test and `INVALID_ARGUMENT` in production, and
 * a page test asserted copy no user would ever see. The cost is that the fake
 * cannot independently disagree with the mapping — `tests/resend/failure-parity`
 * covers that by pinning the mapping against measured responses instead.
 */

/** One seeded domain. `records` may be omitted to model a record-less domain. */
export interface FakeDomainSeed {
  resendDomainId: string
  name: string
  status: string
  canSend?: boolean | undefined
  canReceive?: boolean | undefined
  region?: string | null | undefined
  createdAt?: string | null | undefined
  records?: FakeRecordSeed[] | undefined
}

export interface FakeRecordSeed {
  record: string
  type: string
  name: string
  value: string
  ttl?: string | null | undefined
  priority?: number | null | undefined
  rawStatus?: string | null | undefined
  routingPolicy?: string | null | undefined
}

export interface FakeProviderOptions {
  seed?: FakeDomainSeed[]
  /**
   * The next single call fails, then the provider recovers.
   *
   * Shaped like the API's own error object and mapped through the *same*
   * `mapDomainFailure` the SDK adapter uses. That is deliberate: an earlier
   * version derived the code from `statusCode` alone, which made a duplicate
   * domain (403 `validation_error`) produce `AUTH_PERMISSION_DENIED` here and
   * `INVALID_ARGUMENT` in production — so a page test would have asserted the
   * wrong copy. One mapping function means the fake cannot disagree with reality.
   */
  failNext?: FakeFailure | undefined
  /** Every call takes this long before answering. */
  stallMs?: number | undefined
  /** Per-call bound; a stall longer than this rejects as `NETWORK_ERROR`. */
  timeoutMs?: number | undefined
  /** Makes `createDomain` answer with the id of an already-listed domain. */
  duplicateIds?: boolean | undefined
}

/** The API's error object shape, which is what the fake injects. */
export type FakeFailure = SdkFailureLike

/**
 * Maps an injected failure through the production mapping.
 *
 * The fake must not have its own opinion about what a status code means: the
 * contract suite runs both providers, and a page test using the fake has to see
 * the copy a real user would see.
 */
function failure(error: FakeFailure): AppErrorException {
  return mapDomainFailure(error)
}

function toRecord(seed: FakeRecordSeed): DomainRecord {
  const rawStatus = seed.rawStatus ?? 'not_started'
  return {
    record: seed.record,
    type: seed.type,
    name: seed.name,
    value: seed.value,
    ttl: seed.ttl ?? null,
    priority: seed.priority ?? null,
    status: mapRecordStatus(rawStatus),
    rawStatus,
    routingPolicy: seed.routingPolicy ?? null,
  }
}

interface StoredDomain {
  seed: FakeDomainSeed
  records: DomainRecord[]
}

function toProviderDomain(stored: StoredDomain, withRecords: boolean): ProviderDomain {
  return {
    resendDomainId: stored.seed.resendDomainId,
    name: stored.seed.name,
    status: stored.seed.status,
    region: stored.seed.region ?? null,
    createdAt: stored.seed.createdAt ?? null,
    canSend: stored.seed.canSend ?? false,
    canReceive: stored.seed.canReceive ?? false,
    // `null` is the whole point: list does not carry records.
    records: withRecords ? stored.records.map((record) => ({ ...record })) : null,
  }
}

export function createFakeProvider(options: FakeProviderOptions = {}): DomainProvider {
  const domains: StoredDomain[] = (options.seed ?? []).map((seed) => ({
    seed,
    records: (seed.records ?? []).map(toRecord),
  }))

  let pendingFailure = options.failNext
  /** Receiving MX is only present when the create asked for it (measured shape). */
  let createdCounter = 0
  const stallMs = options.stallMs ?? 0
  const timeoutMs = options.timeoutMs

  /** Applies the injected failures: a pending 429, then the stall/timeout pair. */
  async function beforeCall(): Promise<void> {
    if (pendingFailure !== undefined) {
      const failureOptions = pendingFailure
      pendingFailure = undefined
      throw failure(failureOptions)
    }

    if (stallMs <= 0) return

    if (timeoutMs !== undefined && stallMs > timeoutMs) {
      // Shaped like the SDK's own timeout path: a bounded wait that gives up.
      await new Promise((resolve) => setTimeout(resolve, timeoutMs))
      throw failure({
        statusCode: null,
        name: 'application_error',
        message: 'Resend did not respond in time',
      })
    }
    await new Promise((resolve) => setTimeout(resolve, stallMs))
  }

  function findById(id: string): StoredDomain {
    const found = domains.find((domain) => domain.seed.resendDomainId === id)
    if (found === undefined) throw failure({ statusCode: 404, name: 'not_found', message: 'Domain not found' })
    return found
  }

  return {
    async listDomains() {
      await beforeCall()
      return domains.map((domain) => toProviderDomain(domain, false))
    },

    async createDomain(input: CreateDomainRequest) {
      await beforeCall()
      createdCounter += 1
      const id = options.duplicateIds ? 'rd-verified' : `rd-created-${createdCounter}`

      // Measured: creating with receiving enabled puts the Receiving MX in the
      // create response; without it the record is absent entirely.
      const records: FakeRecordSeed[] = [
        {
          record: 'DKIM',
          type: 'TXT',
          name: `resend._domainkey.${input.name}`,
          value: 'p=fixture-created',
          rawStatus: 'not_started',
        },
        {
          record: 'SPF',
          type: 'TXT',
          name: `send.${input.name}`,
          value: 'v=spf1 include:amazonses.com ~all',
          rawStatus: 'not_started',
        },
      ]
      if (input.receive) {
        records.push({
          record: 'Receiving',
          type: 'MX',
          name: input.name.split('.')[0] ?? input.name,
          value: 'receive.fixture.test',
          priority: 10,
          rawStatus: 'not_started',
        })
      }

      const seed: FakeDomainSeed = {
        resendDomainId: id,
        name: input.name,
        status: 'not_started',
        canSend: true,
        canReceive: input.receive,
      }
      const stored: StoredDomain = { seed, records: records.map(toRecord) }
      domains.push(stored)
      return toProviderDomain(stored, true)
    },

    async getDomain(id: string) {
      await beforeCall()
      return toProviderDomain(findById(id), true)
    },

    async verifyDomain(id: string) {
      await beforeCall()
      const stored = findById(id)
      return toProviderDomain(stored, true)
    },
  }
}
