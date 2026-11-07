import { Resend } from 'resend'
import { AppErrorException } from '../../shared/errors'
import { mapRecordStatus } from '../core/domain-status'
import type { DomainRecord } from '../../shared/schemas/domain-types'
import { mapDomainFailure } from './domain-errors'
import type {
  CreateDomainRequest,
  DomainProvider,
  ProviderDomain,
} from './provider'

/**
 * The only module in the app that talks to the Resend domain API.
 *
 * A-08 asserts with a grep that `from 'resend'` appears nowhere outside
 * `src/main/resend/`; `tests/resend/provider-boundary.test.ts` enforces it.
 *
 * Three behaviours are worth stating because they were measured, not assumed
 * (`docs/spikes/domain-records.md`):
 *
 *  1. `domains.list` returns no `records`; only `create` / `get` do. The adapter
 *     reports `records: null` for a list so a refresh cannot erase the snapshot.
 *  2. `domains.create` only returns the Receiving MX when receiving was requested
 *     in the same call, so `receive` is mapped onto `capabilities.receiving`.
 *  3. The SDK **resolves** with an error object instead of rejecting, so every
 *     call is checked for `response.error` rather than wrapped in try/catch.
 */

/** How long any single domain call may take before it is a `NETWORK_ERROR`. */
export const DEFAULT_DOMAIN_TIMEOUT_MS = 15_000

/** Hard stop for the pagination loop, so a broken `has_more` cannot spin. */
const MAX_LIST_PAGES = 20
const PAGE_SIZE = 100

export interface SdkProviderOptions {
  apiKey: string
  /** Overrides {@link DEFAULT_DOMAIN_TIMEOUT_MS}; tests use a small value. */
  timeoutMs?: number
  /** Injectable transport, so the contract suite runs without the network. */
  fetch?: typeof fetch
  /** Injected clock for `createdAt`-free decisions in tests. Unused elsewhere. */
  now?: () => Date
}

/**
 * The slice of an SDK domain the adapter reads.
 *
 * Declared structurally rather than imported: importing `Domain` from `resend`
 * here is fine (this file is inside the boundary), but the adapter also has to
 * read `records`, which lives on the create/get response types only. One local
 * shape keeps the mapping in one place.
 */
interface SdkDomainLike {
  id: string
  name: string
  status: string
  region?: string | null
  created_at?: string | null
  capabilities?: { sending?: string | null; receiving?: string | null } | null
  records?: ReadonlyArray<SdkRecordLike> | null
}

interface SdkRecordLike {
  record: string
  type: string
  name: string
  value: string
  ttl?: string | null
  priority?: number | null
  status: string
  routing_policy?: string | null
}

interface SdkFailure {
  statusCode?: number | null
  name?: string | null
  message?: string | null
}

/** Throws a typed error for an SDK response that carries one. */
function assertOk<T>(response: { data: T | null; error: SdkFailure | null }): T {
  if (response.error !== null && response.error !== undefined) throw mapDomainFailure(response.error)
  if (response.data === null) {
    // The SDK's own typing allows a null body with no error; treat it as a
    // malformed response rather than returning an object full of undefined.
    throw new AppErrorException('UNKNOWN_ERROR', 'Resend returned an empty response')
  }
  return response.data
}

function toRecord(record: SdkRecordLike): DomainRecord {
  return {
    record: record.record,
    type: record.type,
    name: record.name,
    value: record.value,
    ttl: record.ttl ?? null,
    priority: record.priority ?? null,
    status: mapRecordStatus(record.status),
    rawStatus: record.status,
    routingPolicy: record.routing_policy ?? null,
  }
}

function toProviderDomain(domain: SdkDomainLike): ProviderDomain {
  return {
    resendDomainId: domain.id,
    name: domain.name,
    status: domain.status,
    region: domain.region ?? null,
    createdAt: domain.created_at ?? null,
    // §A-09: capabilities are the only source for these two flags.
    canSend: domain.capabilities?.sending === 'enabled',
    canReceive: domain.capabilities?.receiving === 'enabled',
    // `null` when the response carried no record array at all, `[]` when it
    // carried an empty one. The repository depends on that difference.
    records: Array.isArray(domain.records) ? domain.records.map(toRecord) : null,
  }
}

export function createSdkProvider(options: SdkProviderOptions): DomainProvider {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOMAIN_TIMEOUT_MS
  const baseUrl = process.env['RESEND_BASE_URL']
  const client = new Resend(options.apiKey, baseUrl !== undefined ? { baseUrl } : {})
  // The SDK calls the global `fetch`. Installing the injected transport through
  // the closure keeps the app's production path untouched while letting the
  // contract suite point the real SDK at a local stub.
  const fetchImpl = options.fetch
  const originalFetch = globalThis.fetch

  /** Runs one SDK call under a bound, mapping a timeout to `NETWORK_ERROR`. */
  async function bounded<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const restore = installFetch()
    try {
      return await Promise.race([
        run(controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            // §8 lists 超时 under NETWORK_ERROR, and the domain page has no
            // cancel button: without a bound it would sit on "正在验证…" forever.
            reject(
              new AppErrorException(
                'NETWORK_ERROR',
                'Resend did not respond in time. Check the connection and try again.',
              ),
            )
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      restore()
    }
  }

  /**
   * Swaps the global `fetch` for the injected one, returning a restore function.
   *
   * The SDK captures nothing at construction, so this is the only seam that lets
   * the *real* client be driven by a stub. In production `fetchImpl` is
   * undefined and this is a no-op.
   */
  function installFetch(): () => void {
    if (fetchImpl === undefined) return () => {}
    globalThis.fetch = fetchImpl
    return () => {
      globalThis.fetch = originalFetch
    }
  }

  return {
    async listDomains() {
      // The list endpoint has no `records`, and the caller wants every domain, so
      // the loop is internal. `after` is an exclusive cursor (V-001 §3).
      const collected: ProviderDomain[] = []
      let after: string | undefined
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const pagination = after === undefined ? { limit: PAGE_SIZE } : { limit: PAGE_SIZE, after }
        const response = await bounded((signal) =>
          client.domains.list(pagination, { signal }),
        )
        const data = assertOk(response)
        for (const domain of data.data) collected.push(toProviderDomain(domain as SdkDomainLike))
        if (!data.has_more) return collected
        const last = data.data[data.data.length - 1]
        if (last === undefined) return collected
        after = last.id
      }
      // A `has_more` that never clears is a server problem; returning a silently
      // truncated list would hide it, so say so instead.
      throw new AppErrorException(
        'UNKNOWN_ERROR',
        `Resend reported more than ${String(MAX_LIST_PAGES)} pages of domains`,
      )
    },

    async createDomain(input: CreateDomainRequest) {
      const response = await bounded((signal) =>
        client.domains.create(
          {
            name: input.name,
            // Receiving has to be asked for here, or the response carries no MX
            // record at all and the page has nothing to show.
            capabilities: {
              sending: 'enabled',
              receiving: input.receive ? 'enabled' : 'disabled',
            },
          },
          { signal },
        ),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },

    async getDomain(resendDomainId: string) {
      const response = await bounded((signal) =>
        client.domains.get(resendDomainId, { signal }),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },

    async verifyDomain(resendDomainId: string) {
      // `verify` answers with the id only, not the domain, so the post-request
      // state has to be read back. Verifying twice is safe (server-side
      // idempotent check), which issue 01 confirmed by calling it repeatedly
      // while DNS propagated.
      const verified = await bounded((signal) =>
        client.domains.verify(resendDomainId, { signal }),
      )
      assertOk(verified)
      const response = await bounded((signal) =>
        client.domains.get(resendDomainId, { signal }),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },
  }
}
