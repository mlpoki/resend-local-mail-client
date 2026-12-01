import { createServer } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { SendProviderError } from '../../src/main/resend/errors'
import { createSdkProvider } from '../../src/main/resend/sdk-provider'
import type { OutboundProvider, SendEmailRequest } from '../../src/main/resend/provider'

interface CapturedSendRequest {
  method: string | undefined
  url: string | undefined
  idempotencyKey: string | string[] | undefined
  body: Record<string, unknown>
}

interface SendStub {
  baseUrl: string
  requests: CapturedSendRequest[]
  close: () => Promise<void>
}

async function startSendStub(
  handler: (reqCount: number) =>
    | { status: number; body: unknown }
    | 'hang',
): Promise<SendStub> {
  const requests: CapturedSendRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
      requests.push({
        method: req.method,
        url: req.url,
        idempotencyKey: req.headers['idempotency-key'],
        body,
      })

      const outcome = handler(requests.length)
      if (outcome === 'hang') {
        return
      }
      res.writeHead(outcome.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(outcome.body))
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address from local stub')
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

const servers: SendStub[] = []
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()))
})

const sampleRequest: SendEmailRequest = {
  from: 'Alice <alice@example.com>',
  to: ['bob@example.com'],
  cc: ['carol@example.com'],
  bcc: ['dave@example.com'],
  replyTo: 'reply@example.com',
  subject: 'Hello world',
  text: 'Plain body',
  html: '<p>Plain body</p>',
  headers: {
    'In-Reply-To': '<orig@example.com>',
    References: '<root@example.com> <orig@example.com>',
  },
  idempotencyKey: 'send:draft-1',
}

function runOutboundProviderParity(
  label: string,
  makeSuccess: () => Promise<{ provider: OutboundProvider; inspect?: () => CapturedSendRequest[] }>,
  make5xx: () => Promise<OutboundProvider>,
  makeTimeout: () => Promise<OutboundProvider>,
): void {
  describe(`outbound provider (${label})`, () => {
    it('sends payload with idempotency key and returns resendEmailId', async () => {
      const { provider, inspect } = await makeSuccess()
      const res = await provider.sendEmail(sampleRequest)
      expect(res.resendEmailId.length).toBeGreaterThan(0)

      if (inspect) {
        const captured = inspect()
        expect(captured).toHaveLength(1)
        expect(captured[0]?.method).toBe('POST')
        expect(captured[0]?.url).toBe('/emails')
        expect(captured[0]?.idempotencyKey).toBe('send:draft-1')
        expect(captured[0]?.body).toMatchObject({
          from: 'Alice <alice@example.com>',
          to: ['bob@example.com'],
          cc: ['carol@example.com'],
          bcc: ['dave@example.com'],
          reply_to: 'reply@example.com',
          subject: 'Hello world',
          text: 'Plain body',
          html: '<p>Plain body</p>',
          headers: {
            'In-Reply-To': '<orig@example.com>',
            References: '<root@example.com> <orig@example.com>',
          },
        })
      }
    })

    it('maps 5xx to SendProviderError with unknown disposition', async () => {
      const provider = await make5xx()
      let caught: unknown
      try {
        await provider.sendEmail(sampleRequest)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SendProviderError)
      expect((caught as SendProviderError).disposition).toBe('unknown')
      expect((caught as SendProviderError).code).toBe('UNKNOWN_ERROR')
    })

    it('maps timeout to NETWORK_ERROR with unknown disposition', async () => {
      const provider = await makeTimeout()
      let caught: unknown
      try {
        await provider.sendEmail(sampleRequest)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SendProviderError)
      expect((caught as SendProviderError).disposition).toBe('unknown')
      expect((caught as SendProviderError).code).toBe('NETWORK_ERROR')
    })
  })
}

runOutboundProviderParity(
  'fake',
  async () => {
    const sent: SendEmailRequest[] = []
    const provider = createFakeProvider({
      sendOutcomes: [{ id: 're_fake_123' }],
      onSend: (req) => sent.push(req),
    })
    return { provider }
  },
  async () =>
    createFakeProvider({
      sendOutcomes: [{ error: { statusCode: 503, name: 'internal_server_error', message: 'Busy' } }],
    }),
  async () => createFakeProvider({ stallMs: 2_000, timeoutMs: 25 }),
)

runOutboundProviderParity(
  'sdk',
  async () => {
    const stub = await startSendStub(() => ({ status: 200, body: { id: 're_sdk_456' } }))
    servers.push(stub)
    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: stub.baseUrl })
    return { provider, inspect: () => stub.requests }
  },
  async () => {
    const stub = await startSendStub(() => ({
      status: 502,
      body: { statusCode: 502, name: 'internal_server_error', message: 'Bad Gateway' },
    }))
    servers.push(stub)
    return createSdkProvider({ apiKey: 're_TEST', baseUrl: stub.baseUrl })
  },
  async () => {
    const stub = await startSendStub(() => 'hang')
    servers.push(stub)
    return createSdkProvider({ apiKey: 're_TEST', baseUrl: stub.baseUrl, timeoutMs: 50 })
  },
)

describe('sdk outbound ECONNREFUSED classification', () => {
  it('surfaces ECONNREFUSED as retryable_before_reach instead of swallowing fetch cause', async () => {
    const stub = await startSendStub(() => ({ status: 200, body: { id: 'never' } }))
    const closedUrl = stub.baseUrl
    await stub.close()

    const provider = createSdkProvider({ apiKey: 're_TEST', baseUrl: closedUrl })
    let caught: unknown
    try {
      await provider.sendEmail(sampleRequest)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(SendProviderError)
    expect((caught as SendProviderError).code).toBe('NETWORK_ERROR')
    expect((caught as SendProviderError).disposition).toBe('retryable_before_reach')
    expect((caught as SendProviderError).transportCode).toBe('ECONNREFUSED')
  })
})
