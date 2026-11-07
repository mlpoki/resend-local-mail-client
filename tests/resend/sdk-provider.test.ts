import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import { runProviderContract } from './provider-contract.helper'

/**
 * The SDK adapter, held to the *same* contract as the fake (A-08).
 *
 * It talks to a real local HTTP server rather than the network, and to a real
 * `Resend` client rather than a stubbed transport. That combination is the point:
 * request building, response parsing and abort/timeout handling all run for real,
 * so the contract is checked against the SDK's actual behaviour instead of against
 * a double that could agree with a mistaken reading of it.
 *
 * The server serves the payload shapes measured on 2026-11-07
 * (`docs/spikes/domain-records.md`), including the awkward parts: `domains.list`
 * carries no records, and a create only returns the Receiving MX when receiving
 * was requested.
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
 * `domains.get` record shapes, as recorded. Note the SPF MX: DNS type MX does not
 * mean "receiving", which is why records are identified by `record`.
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

/** Records a real create would produce, independent of the list fixtures. */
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

interface StubOptions {
  domains: ReadonlyArray<typeof VERIFIED_DOMAIN>
  /** Force one status code + body for every request. */
  force?: { status: number; body: unknown } | undefined
  /** Never answer, so the adapter's own bound has to fire. */
  hang?: boolean | undefined
}

interface StubServer {
  baseUrl: string
  /** Request bodies received by `POST /domains`, for request-shape assertions. */
  created: unknown[]
  close(): Promise<void>
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/**
 * Starts a real HTTP server that answers like the domain API.
 *
 * It binds to `127.0.0.1` on an ephemeral port, so parallel test files cannot
 * collide and nothing leaves the machine.
 */
async function startStub(options: StubOptions): Promise<StubServer> {
  const created: unknown[] = []

  const server: Server = createServer((request, response) => {
    void (async () => {
      if (options.hang === true) {
        // Hold the socket open without answering; the adapter must time out.
        return
      }
      if (options.force !== undefined) {
        json(response, options.force.body, options.force.status)
        return
      }

      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname

      if (path === '/domains' && request.method === 'POST') {
        const body = await readBody(request)
        const parsed = JSON.parse(body) as {
          name?: string
          capabilities?: { receiving?: string }
        }
        created.push(parsed)
        const wantsReceiving = parsed.capabilities?.receiving === 'enabled'
        const name = parsed.name ?? 'created.example.test'
        json(response, {
          id: `rd-created-${name}`,
          name,
          status: 'not_started',
          created_at: '2026-11-07 12:00:00.000000+00',
          region: 'us-east-1',
          capabilities: { sending: 'enabled', receiving: wantsReceiving ? 'enabled' : 'disabled' },
          records: [...CREATE_RECORDS, ...(wantsReceiving ? [RECEIVING_RECORD] : [])],
        })
        return
      }

      if (path === '/domains') {
        // An `after=` page is always empty, so the adapter's pagination stops.
        if (url.searchParams.has('after')) {
          json(response, { object: 'list', has_more: false, data: [] })
          return
        }
        json(response, { object: 'list', has_more: false, data: options.domains })
        return
      }

      const match = /^\/domains\/([^/]+)(\/verify)?$/.exec(path)
      if (match !== null) {
        const id = decodeURIComponent(match[1] ?? '')
        const domain = options.domains.find((candidate) => candidate.id === id)
        if (domain === undefined) {
          json(response, { statusCode: 404, name: 'not_found', message: 'Domain not found' }, 404)
          return
        }
        if (match[2] === '/verify') {
          json(response, { object: 'domain', id: domain.id })
          return
        }
        json(response, { ...domain, object: 'domain', records: DOMAIN_RECORDS })
        return
      }

      json(response, { statusCode: 404, name: 'not_found', message: `Unstubbed ${path}` }, 404)
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    created,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}

/** Every server started by a case, closed once the file finishes. */
const servers: StubServer[] = []

async function stub(options: StubOptions): Promise<StubServer> {
  const started = await startStub(options)
  servers.push(started)
  return started
}

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()))
})

/**
 * Builds the contract's providers lazily.
 *
 * Each contract call needs a *fresh* server, because the rate-limited and hanging
 * variants must not leak into the healthy ones; `startStub` is `async` and the
 * contract interface is synchronous, so the providers are resolved up front here.
 */
const empty = await stub({ domains: [] })
const verified = await stub({ domains: [VERIFIED_DOMAIN] })
const rateLimited = await stub({
  domains: [],
  force: {
    status: 429,
    body: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' },
  },
})
const stalled = await stub({ domains: [], hang: true })
const twoDomains = await stub({ domains: [VERIFIED_DOMAIN, PENDING_DOMAIN] })

runProviderContract('sdk', {
  empty: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: empty.baseUrl }),
  verified: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: verified.baseUrl }),
  rateLimited: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: rateLimited.baseUrl }),
  stalled: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: stalled.baseUrl, timeoutMs: 60 }),
  twoDomains: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: twoDomains.baseUrl }),
})

describe('sdk provider · create request', () => {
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
