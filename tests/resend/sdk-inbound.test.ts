import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import { runInboundContract } from './inbound-contract.helper'
import { startStub, type StubInbound, type StubServer } from './sdk-stub'

/**
 * The SDK half of the receiving contract.
 *
 * Driven against the loopback stub rather than the live API, for the same reason
 * ticket 05's domain contract is: 429, a stalled call and a 404 cannot be produced
 * on demand against a real account. The stub serves V-001's *measured* shapes, so
 * the adapter is exercised against what the API actually returns rather than
 * against what its type definitions promise.
 *
 * The point of running the same suite as the fake is that a behaviour only one
 * implementation got right cannot hide: `content_disposition` normalisation, the
 * detail-only fields, and the exclusive cursor are all asserted for both.
 */

const servers: StubServer[] = []

async function stub(options: Parameters<typeof startStub>[0]): Promise<StubServer> {
  const started = await startStub(options)
  servers.push(started)
  return started
}

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()))
})

/**
 * Runs `drive` against a proxy that forwards to `baseUrl` and records the last
 * request's query string.
 *
 * A proxy rather than a stub feature because the point is to observe **what the SDK
 * client actually puts on the wire** — request building is part of the adapter's
 * contract, and the stub's handler cannot answer "did the adapter send this parameter".
 * The proxy answers by delegating, so the response shape is unchanged.
 */
async function recordQuery(
  baseUrl: string,
  drive: (proxyBaseUrl: string) => Promise<void>,
): Promise<URLSearchParams> {
  let lastQuery = new URLSearchParams()

  const proxy = createServer(async (request, response) => {
    const incoming = new URL(request.url ?? '/', 'http://placeholder')
    lastQuery = incoming.searchParams

    // Delegate the whole request (method, body, path, query) to the real stub.
    const method = request.method ?? 'GET'
    const forwarded = await fetch(`${baseUrl}${request.url ?? '/'}`, {
      method,
      ...(method === 'GET' || method === 'HEAD'
        ? {}
        : {
            body: await readAll(request),
            headers: { 'content-type': request.headers['content-type'] ?? 'application/json' },
          }),
    })
    const body = Buffer.from(await forwarded.arrayBuffer())
    response.writeHead(forwarded.status, { 'content-type': forwarded.headers.get('content-type') ?? 'application/json' })
    response.end(body)
  })

  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()))
  const { port } = proxy.address() as AddressInfo
  try {
    await drive(`http://127.0.0.1:${String(port)}`)
    return lastQuery
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
  }
}

async function readAll(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

/** Three mails, newest first, with V-001's field presence. */
const THREE_MAILS: StubInbound[] = [
  {
    id: 're-mail-3',
    from: 'Carol <Carol@Example.Test>',
    to: ['a@inbox.example.test'],
    subject: 'Newest',
    createdAt: '2026-11-07T12:00:00.000Z',
    message_id: '<three@example.test>',
    text: 'newest body',
    headers: { 'message-id': '<three@example.test>', from: 'Carol <Carol@Example.Test>' },
  },
  {
    id: 're-mail-2',
    from: 'bob@example.test',
    to: ['b@inbox.example.test'],
    subject: 'Middle',
    createdAt: '2026-11-07T11:00:00.000Z',
    message_id: '<two@example.test>',
    html: '<p>middle <b>body</b></p>',
    headers: { 'message-id': '<two@example.test>' },
  },
  {
    id: 're-mail-1',
    from: 'alice@example.test',
    to: ['a@inbox.example.test'],
    subject: 'Oldest',
    createdAt: '2026-11-07T10:00:00.000Z',
    message_id: '<one@example.test>',
    text: 'oldest body',
    headers: { 'message-id': '<one@example.test>' },
  },
]

const WITH_ATTACHMENT: StubInbound[] = [
  {
    id: 're-mail-att',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    subject: 'With parts',
    createdAt: '2026-11-07T12:00:00.000Z',
    message_id: '<att@example.test>',
    text: 'body with parts',
    received_for: ['Bounce@Inbox.Example.Test'],
    attachments: [
      {
        id: 'ra-inline',
        filename: 'logo.png',
        size: 68,
        content_type: 'image/png',
        content_id: 'sample-inline-image',
        // Measured as a raw nullable DB string, so a null here is what the API
        // actually sends for some rows.
        content_disposition: null,
      },
      {
        id: 'ra-file',
        filename: 'notes.txt',
        size: 28,
        content_type: 'text/plain',
        content_id: null,
        content_disposition: 'attachment',
      },
    ],
  },
]

const emptyStub = await stub({ domains: [], inbound: [] })
const threeStub = await stub({ domains: [], inbound: THREE_MAILS })
const attachmentStub = await stub({ domains: [], inbound: WITH_ATTACHMENT })
const rateLimitedStub = await stub({
  domains: [],
  force: {
    status: 429,
    body: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' },
  },
})
const stalledStub = await stub({ domains: [], hang: true })

runInboundContract('sdk', {
  empty: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: emptyStub.baseUrl }),
  threeMails: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl }),
  rateLimited: () => createSdkProvider({ apiKey: 're_TEST', baseUrl: rateLimitedStub.baseUrl }),
  stalled: () =>
    createSdkProvider({ apiKey: 're_TEST', baseUrl: stalledStub.baseUrl, timeoutMs: 60 }),
  withAttachment: () =>
    createSdkProvider({ apiKey: 're_TEST', baseUrl: attachmentStub.baseUrl }),
})

describe('sdk · receiving request shapes', () => {
  it('requests the receiving path, not the inbound path its doc comment names', async () => {
    // V-001 §1: the SDK type's own comment says `GET /inbounds/{id}`, but the real
    // path is `/emails/receiving/{id}`. The stub serves only the real one, so an
    // adapter written from the comment would 404 here.
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl })
    await expect(provider.getInbound('re-mail-1')).resolves.toMatchObject({
      resendEmailId: 're-mail-1',
    })
  })

  it('omits after entirely when the cursor is null or empty', async () => {
    // Sending `after=''` would be read by the API as "the id empty string"; V-001
    // §3 records that an absent cursor is what means the first page.
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl })

    for (const after of [null, '', undefined]) {
      const page = await provider.listInbound({ limit: 2, after })
      expect(page.items.map((item) => item.resendEmailId)).toEqual(['re-mail-3', 're-mail-2'])
    }
  })

  it('accepts html_format without changing the shape it returns', async () => {
    // V-001 §4 measured both forms: `data_uri` (default) inlines base64 images and
    // `cid` keeps the original references. The adapter has to forward the option;
    // the body itself is the API's business, so this asserts only that the call
    // succeeds and still returns a detail rather than, say, a list row.
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl })
    const detail = await provider.getInbound('re-mail-3', { htmlFormat: 'cid' })

    expect(detail.resendEmailId).toBe('re-mail-3')
    expect(detail.text).toBe('newest body')
  })

  it('puts html_format=cid on the wire, not just in the argument', async () => {
    // The stub ignores the parameter, so without observing the request the whole B-05
    // path could be silently asking for the API's default (`data_uri`) — under which
    // there is no `cid:` reference to inline and the 5 MB ceiling never applies.
    // That is a failure mode no unit test of the inliner can see, so it is pinned here
    // at the transport: what actually goes out on the query string.
    const query = await recordQuery(threeStub.baseUrl, async (baseUrl) => {
      const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl })
      await provider.getInbound('re-mail-3', { htmlFormat: 'cid' })
    })

    expect(query.get('html_format')).toBe('cid')
  })

  it('omits html_format when the caller does not ask for one', async () => {
    // The default must stay the API's default: sending a format the caller did not
    // request would change the stored body for every pre-existing caller.
    const query = await recordQuery(threeStub.baseUrl, async (baseUrl) => {
      const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl })
      await provider.getInbound('re-mail-3')
    })

    expect(query.has('html_format')).toBe(false)
  })

  it('keeps an absent body distinct from an empty one', async () => {
    // `?? null` vs `?? ''` decides whether the archive stores "no HTML part" or
    // "a zero-length HTML part"; B-03's `search_text` fallback depends on it.
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl })
    const detail = await provider.getInbound('re-mail-1')

    expect(detail.text).toBe('oldest body')
    expect(detail.html).toBeNull()
  })

  it('lower-cases nothing itself, because that is core/mime\'s job', async () => {
    // The adapter must pass the raw `from` through: parsing in two places is how
    // `Name <addr>` and `addr` start disagreeing about the display name.
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: threeStub.baseUrl })
    const detail = await provider.getInbound('re-mail-3')

    expect(detail.from).toBe('Carol <Carol@Example.Test>')
  })
})
