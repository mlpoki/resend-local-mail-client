import { describe, expect, it } from 'vitest'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import { runProviderContract } from './provider-contract.helper'

/**
 * The SDK adapter, held to the *same* contract as the fake (A-08).
 *
 * It talks to a local stub of `api.resend.com` rather than the network, for two
 * reasons: the suite has to pass on a machine with no account attached, and
 * "429", "unknown id" and "stalled call" are either impossible or destructive to
 * arrange against a live account. The stub serves the JSON shapes measured on
 * 2026-11-07 (`docs/spikes/domain-records.md`), so the adapter is still parsed
 * against real payload structure rather than a hand-rolled ideal.
 */

/** `domains.list` item shape, as recorded. */
const VERIFIED_DOMAIN = {
  id: 'rd-verified',
  name: 'verified.example.test',
  status: 'verified',
  created_at: '2026-11-06 04:10:53.464522+00',
  region: 'ap-northeast-1',
  capabilities: { sending: 'enabled', receiving: 'enabled' },
}

const PENDING_DOMAIN = {
  id: 'rd-pending',
  name: 'pending.example.test',
  status: 'pending',
  created_at: '2026-11-07 01:00:00.000000+00',
  region: 'us-east-1',
  capabilities: { sending: 'disabled', receiving: 'disabled' },
}

/**
 * `domains.get` record shapes, as recorded. Note the SPF MX: type MX does not
 * mean "receiving", which is why records are identified by `record` and not by
 * DNS type.
 */
const DOMAIN_RECORDS = [
  {
    record: 'DKIM',
    name: 'resend._domainkey.verified',
    value: 'p=fixture',
    type: 'TXT',
    ttl: 'Auto',
    status: 'verified',
  },
  {
    record: 'SPF',
    name: 'send.verified',
    value: 'feedback-smtp.ap-northeast-1.amazonses.com',
    type: 'MX',
    ttl: 'Auto',
    status: 'verified',
    priority: 10,
  },
  {
    record: 'Receiving',
    name: 'verified',
    value: 'receive-apne1.forge.rmta.net',
    type: 'MX',
    ttl: 'Auto',
    status: 'verified',
    priority: 10,
  },
]

/** The fixtures a *create* response carries, independent of the list stub. */
const CREATE_RECORDS = [
  {
    record: 'DKIM',
    name: 'resend._domainkey.created',
    value: 'p=created-fixture',
    type: 'TXT',
    ttl: 'Auto',
    status: 'not_started',
  },
  {
    record: 'SPF',
    name: 'send.created',
    value: 'v=spf1 include:amazonses.com ~all',
    type: 'TXT',
    ttl: 'Auto',
    status: 'not_started',
  },
]

const RECEIVING_RECORD = {
  record: 'Receiving',
  name: 'created',
  value: 'receive.forge.rmta.net',
  type: 'MX',
  ttl: 'Auto',
  status: 'not_started',
  priority: 10,
}

/**
 * The input type the stub fetch accepts.
 *
 * Declared locally because this test's tsconfig has no DOM lib: `fetch`'s own
 * `RequestInfo` is not in scope, and the SDK only ever passes a string URL.
 */
type FetchInput = string | URL | Request

interface StubBehaviour {
  /** The account's domains, as `domains.list` reports them. */
  domains: ReadonlyArray<typeof VERIFIED_DOMAIN>
  records: ReadonlyArray<Record<string, unknown>>
  /** Forces one status code + body for every request. */
  force?: { status: number; body: unknown } | undefined
  /** Never answers, modelling a black-holed connection. */
  hang?: boolean | undefined
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: FetchInput): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return input
  return new URL(input.url)
}

/**
 * A `fetch` stand-in for the SDK. The SDK resolves rather than rejects on
 * failure, so returning an error body is exactly how it behaves in production.
 */
function stubFetch(behaviour: StubBehaviour): typeof fetch {
  return (async (input: FetchInput, init?: RequestInit) => {
    if (behaviour.hang === true) await new Promise(() => {})
    if (behaviour.force !== undefined) return jsonResponse(behaviour.force.body, behaviour.force.status)

    const url = requestUrl(input)
    const path = url.pathname

    if (path === '/domains' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body ?? '{}')) as {
        name?: string
        capabilities?: { receiving?: string }
      }
      const wantsReceiving = payload.capabilities?.receiving === 'enabled'
      const name = payload.name ?? 'created.example.test'
      const created = {
        id: `rd-created-${name}`,
        name,
        status: 'not_started',
        created_at: '2026-11-07 12:00:00.000000+00',
        region: 'us-east-1',
        capabilities: { sending: 'enabled', receiving: wantsReceiving ? 'enabled' : 'disabled' },
      }
      // Measured: the create response carries the records the account would get,
      // and the Receiving MX appears only when receiving was requested.
      // Synthesised here rather than borrowed from `behaviour.records`, so an
      // otherwise-empty stub still models a real create.
      const records = [...CREATE_RECORDS, ...(wantsReceiving ? [RECEIVING_RECORD] : [])]
      return jsonResponse({ ...created, records })
    }

    if (path === '/domains') {
      // A `after=` page is always empty, so the adapter's pagination terminates.
      if (url.searchParams.has('after')) {
        return jsonResponse({ object: 'list', has_more: false, data: [] })
      }
      return jsonResponse({ object: 'list', has_more: false, data: behaviour.domains })
    }

    const idMatch = /^\/domains\/([^/]+)(\/verify)?$/.exec(path)
    if (idMatch !== null) {
      const id = decodeURIComponent(idMatch[1] ?? '')
      const domain = behaviour.domains.find((candidate) => candidate.id === id)
      if (domain === undefined) {
        return jsonResponse({ statusCode: 404, name: 'not_found', message: 'Domain not found' }, 404)
      }
      if (idMatch[2] === '/verify') return jsonResponse({ object: 'domain', id: domain.id })
      return jsonResponse({ ...domain, object: 'domain', records: behaviour.records })
    }

    return jsonResponse({ statusCode: 404, name: 'not_found', message: `Unstubbed ${path}` }, 404)
  }) as unknown as typeof fetch
}

runProviderContract('sdk', {
  empty: () => createSdkProvider({ apiKey: 're_TEST', fetch: stubFetch({ domains: [], records: [] }) }),
  verified: () => createSdkProvider({ apiKey: 're_TEST', fetch: stubFetch({ domains: [VERIFIED_DOMAIN], records: DOMAIN_RECORDS }) }),
  rateLimited: () =>
    createSdkProvider({
      apiKey: 're_TEST',
      fetch: stubFetch({
        domains: [],
        records: [],
        force: {
          status: 429,
          body: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' },
        },
      }),
    }),
  stalled: () =>
    createSdkProvider({
      apiKey: 're_TEST',
      timeoutMs: 25,
      fetch: stubFetch({ domains: [], records: [], hang: true }),
    }),
  twoDomains: () =>
    createSdkProvider({
      apiKey: 're_TEST',
      fetch: stubFetch({ domains: [VERIFIED_DOMAIN, PENDING_DOMAIN], records: DOMAIN_RECORDS }),
    }),
})

describe('sdk provider · create request', () => {
  it('asks Resend for receiving capability so the MX comes back immediately', async () => {
    const bodies: unknown[] = []
    const stub = stubFetch({ domains: [], records: DOMAIN_RECORDS })
    const provider = createSdkProvider({
      apiKey: 're_TEST',
      fetch: (async (input: FetchInput, init?: RequestInit) => {
        if (init?.method === 'POST') bodies.push(JSON.parse(String(init.body ?? '{}')))
        return stub(input, init)
      }) as unknown as typeof fetch,
    })

    await provider.createDomain({ name: 'fresh.example.test', receive: true })
    expect(bodies[0]).toMatchObject({ capabilities: { sending: 'enabled', receiving: 'enabled' } })
  })

  it('leaves receiving disabled when the caller did not ask for it', async () => {
    const bodies: unknown[] = []
    const stub = stubFetch({ domains: [], records: DOMAIN_RECORDS })
    const provider = createSdkProvider({
      apiKey: 're_TEST',
      fetch: (async (input: FetchInput, init?: RequestInit) => {
        if (init?.method === 'POST') bodies.push(JSON.parse(String(init.body ?? '{}')))
        return stub(input, init)
      }) as unknown as typeof fetch,
    })

    await provider.createDomain({ name: 'plain.example.test', receive: false })
    expect(bodies[0]).toMatchObject({ capabilities: { receiving: 'disabled' } })
  })
})
