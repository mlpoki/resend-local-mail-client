import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A real local HTTP server that answers like the Resend domain API.
 *
 * Used by `contract.test.ts` to drive the *real* `Resend` client without the
 * network: request building, response parsing and abort handling all run for
 * real, which is what makes the SDK half of the contract meaningful. A live
 * account cannot express 429 / unknown-id / a stalled call on demand.
 *
 * The payload shapes are the ones measured on 2026-11-07
 * (`docs/spikes/domain-records.md`), including the awkward parts: `domains.list`
 * carries no records, and a create only returns the Receiving MX when receiving
 * was requested.
 */

/** `domains.list` item shape, as recorded. */
export const VERIFIED_DOMAIN = {
  id: 'rd-verified',
  name: 'verified.example.test',
  status: 'verified',
  created_at: '2026-11-06 04:10:53.464522+00',
  region: 'ap-northeast-1',
  capabilities: { sending: 'enabled', receiving: 'enabled' },
}

export const PENDING_DOMAIN = {
  id: 'rd-pending',
  name: 'pending.example.test',
  status: 'pending',
  created_at: '2026-11-07 01:00:00.000000+00',
  region: 'us-east-1',
  capabilities: { sending: 'disabled', receiving: 'disabled' },
}

/**
 * `domains.get` record shapes, as recorded.
 *
 * Note the SPF MX: DNS type `MX` does not mean "receiving", which is why records
 * are identified by their `record` field rather than by type.
 */
export const DOMAIN_RECORDS = [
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

export interface StubOptions {
  /** The account's domains, as `domains.list` reports them. */
  domains: ReadonlyArray<typeof VERIFIED_DOMAIN>
  /** Received mail, newest first, as `/emails/receiving` reports it. */
  inbound?: ReadonlyArray<StubInbound> | undefined
  /** Force one status code + body for every request. */
  force?: { status: number; body: unknown } | undefined
  /** Never answer, so the adapter's own bound has to fire. */
  hang?: boolean | undefined
}

/**
 * One received mail as the stub serves it.
 *
 * Field presence follows V-001's measured shape rather than the type definitions:
 * the list row carries no `html` / `text` / `headers` / `raw`, and `received_for`
 * only appears on the detail. A stub that served everything everywhere would let
 * an adapter that reads bodies from the summary pass.
 */
export interface StubInbound {
  id: string
  from: string
  to: string[]
  cc?: string[] | undefined
  bcc?: string[] | undefined
  subject?: string | undefined
  createdAt: string
  message_id: string
  text?: string | null | undefined
  html?: string | null | undefined
  headers?: Record<string, string> | null | undefined
  received_for?: string[] | undefined
  attachments?:
    | ReadonlyArray<{
        id: string
        filename: string | null
        size: number
        content_type: string
        content_id: string | null
        /** Raw DB value, as measured: nullable, not a literal union. */
        content_disposition: string | null
      }>
    | undefined
}

/**
 * The list row.
 *
 * Built by omission from the same fixture the detail uses, so the two cannot
 * drift: the fields V-001 measured as detail-only (body, headers, landing
 * address) are simply not there on the list.
 */
function toListRow(mail: StubInbound) {
  const row: Record<string, unknown> = {
    id: mail.id,
    to: mail.to,
    from: mail.from,
    created_at: mail.createdAt,
    subject: mail.subject ?? '',
    bcc: mail.bcc ?? [],
    cc: mail.cc ?? [],
    reply_to: [],
    message_id: mail.message_id,
    attachments: mail.attachments ?? [],
  }
  return row
}

export interface StubServer {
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
 * Starts a real HTTP server on an ephemeral loopback port.
 *
 * Binding to port 0 keeps parallel test files from colliding and keeps every
 * request on the machine.
 */
export async function startStub(options: StubOptions): Promise<StubServer> {
  const created: unknown[] = []

  const server: Server = createServer((request, response) => {
    void (async () => {
      if (options.hang === true) return
      if (options.force !== undefined) {
        json(response, options.force.body, options.force.status)
        return
      }

      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname

      // ---- receiving ------------------------------------------------------
      // `/emails/receiving` (list) and `/emails/receiving/{id}` (detail), plus the
      // two attachment endpoints. Real paths, verified against the SDK source in
      // V-001 §1 — the SDK's own doc comment on the detail type says
      // `/inbounds/{id}`, which is a stale leftover and would 404.
      if (path === '/emails/receiving') {
        const inbound = options.inbound ?? []
        const limit = Number(url.searchParams.get('limit') ?? '20')
        const after = url.searchParams.get('after')
        let start = 0
        if (after !== null && after.length > 0) {
          const index = inbound.findIndex((mail) => mail.id === after)
          start = index === -1 ? 0 : index + 1
        }
        const slice = inbound.slice(start, start + limit)
        json(response, {
          object: 'list',
          has_more: start + limit < inbound.length,
          data: slice.map(toListRow),
        })
        return
      }

      const attachmentRoute = /^\/emails\/receiving\/([^/]+)\/attachments(?:\/([^/]+))?$/.exec(path)
      if (attachmentRoute !== null) {
        const emailId = decodeURIComponent(attachmentRoute[1] ?? '')
        const attachmentId = attachmentRoute[2]
        const mail = (options.inbound ?? []).find((candidate) => candidate.id === emailId)
        if (mail === undefined) {
          json(response, { statusCode: 404, name: 'not_found', message: 'Email not found' }, 404)
          return
        }
        const rows = (mail.attachments ?? []).map((attachment) => ({
          id: attachment.id,
          filename: attachment.filename,
          size: attachment.size,
          content_type: attachment.content_type,
          content_disposition: attachment.content_disposition === 'inline' ? 'inline' : 'attachment',
          download_url: `https://stub.invalid/${emailId}/${attachment.id}`,
          expires_at: '2026-11-08T12:00:00.000Z',
        }))
        if (attachmentId === undefined) {
          json(response, { object: 'list', has_more: false, data: rows })
          return
        }
        const found = rows.find((row) => row.id === decodeURIComponent(attachmentId))
        if (found === undefined) {
          json(response, { statusCode: 404, name: 'not_found', message: 'Attachment not found' }, 404)
          return
        }
        json(response, { object: 'attachment', ...found })
        return
      }

      const inboundRoute = /^\/emails\/receiving\/([^/]+)$/.exec(path)
      if (inboundRoute !== null) {
        const id = decodeURIComponent(inboundRoute[1] ?? '')
        const mail = (options.inbound ?? []).find((candidate) => candidate.id === id)
        if (mail === undefined) {
          json(response, { statusCode: 404, name: 'not_found', message: 'Email not found' }, 404)
          return
        }
        json(response, {
          ...toListRow(mail),
          object: 'email',
          html: mail.html ?? null,
          text: mail.text ?? null,
          headers: mail.headers ?? {},
          received_for: mail.received_for ?? mail.to,
        })
        return
      }

      if (path === '/domains' && request.method === 'POST') {
        const parsed = JSON.parse(await readBody(request)) as {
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
