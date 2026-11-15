import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import {
  INLINE_IMAGE_MAX_BYTES,
  createInlineImageInliner,
  inlineCidImages as inlineCidImagesForMail,
  type InlineCidInput,
  type InlineImageFetch,
  type InlineImageHttpResponse,
} from '../../src/main/core/sync/inline-images'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import type { InboundAttachmentRef, InboundDetail } from '../../src/main/resend/provider'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-05: `cid:` images become `data:` URIs before the HTML is archived.
 *
 * The design doc's rules (`docs/v1-scope.md` §6.2) are four, and the negative ones
 * carry the security weight:
 *
 *  1. a `cid:` image is fetched and inlined as `data:`;
 *  2. a single image over 5 MB is skipped and **marked**, not silently dropped;
 *  3. a failed download must not cost the mail its body — the original `cid:`
 *     reference stays and the mail is still `complete`;
 *  4. a remote `http(s)` image is never rewritten. Replacing it would be the
 *     renderer's placeholder job (B-10), and doing it here would make the archive
 *     unable to show what the sender actually sent.
 *
 * Rule 4 is the one a well-meaning "inline everything" implementation breaks, so it
 * is asserted from both directions: the `http(s)` URL survives verbatim, and the
 * fetcher is never asked for it.
 */

const INLINE = (overrides: Partial<InboundAttachmentRef> = {}): InboundAttachmentRef => ({
  id: 'ra-logo',
  filename: 'logo.png',
  size: 68,
  contentType: 'image/png',
  contentId: 'logo@example.test',
  disposition: 'inline',
  ...overrides,
})

/** Bytes that are obviously not an image, so a base64 expectation is computable. */
const PNG_BYTES = new Uint8Array([137, 80, 78, 71])
/** `iVBORw==`, the base64 of the four bytes above. Derived by hand, not by code. */
const PNG_BASE64 = 'iVBORw=='
const PNG_DATA_URI = `data:image/png;base64,${PNG_BASE64}`

function recordingFetch(options: {
  body?: Uint8Array
  bytes?: Record<string, Uint8Array>
  failFor?: readonly string[]
  throwFor?: readonly string[]
} = {}): InlineImageFetch & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async fetch(attachment) {
      asked.push(attachment.id)
      if ((options.throwFor ?? []).includes(attachment.id)) {
        throw new AppErrorException('NETWORK_ERROR', 'download failed')
      }
      if ((options.failFor ?? []).includes(attachment.id)) {
        throw new AppErrorException('ATTACHMENT_FAILED', 'gone')
      }
      return options.bytes?.[attachment.id] ?? options.body ?? PNG_BYTES
    },
  }
}

/**
 * Defaults the mail id every {@link InlineCidInput} needs.
 *
 * The id only exists so the fetcher can resolve a signed URL, which most body-level
 * cases do not exercise; defaulting it is what lets those tests stay about the HTML.
 * The archive-level cases at the end pass it explicitly, because there it has to name
 * a real row.
 */
const MAIL_ID = 're-test'

function inlineCidImages(
  input: Omit<InlineCidInput, 'resendEmailId'> & { resendEmailId?: string },
  fetcher: InlineImageFetch,
) {
  return inlineCidImagesForMail(
    { ...input, resendEmailId: input.resendEmailId ?? MAIL_ID },
    fetcher,
  )
}

// ------------------------------------------------------------------ the happy path

describe('inline images · replacing a cid: reference', () => {
  it('inlines one cid image as a data URI', async () => {
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      { html: '<p>hi</p><img src="cid:logo@example.test">', attachments: [INLINE()] },
      fetcher,
    )

    expect(result.html).toBe(`<p>hi</p><img src="${PNG_DATA_URI}">`)
    expect(result.inlined).toEqual([{ contentId: 'logo@example.test', attachmentId: 'ra-logo' }])
    expect(result.skipped).toEqual([])
    expect(fetcher.asked).toEqual(['ra-logo'])
  })

  it('inlines several images and leaves the surrounding markup alone', async () => {
    const fetcher = recordingFetch({ bytes: { 'ra-a': PNG_BYTES, 'ra-b': PNG_BYTES } })

    const result = await inlineCidImages(
      {
        html: '<img alt="a" src="cid:a@x.test"><br><img src="cid:b@x.test">',
        attachments: [
          INLINE({ id: 'ra-a', contentId: 'a@x.test' }),
          INLINE({ id: 'ra-b', contentId: 'b@x.test' }),
        ],
      },
      fetcher,
    )

    expect(result.html).toBe(
      `<img alt="a" src="${PNG_DATA_URI}"><br><img src="${PNG_DATA_URI}">`,
    )
    expect(result.inlined).toHaveLength(2)
  })

  it('matches a content id that arrives wrapped in angle brackets', async () => {
    // Measured 2026-11-15 against the live API (`spikes/v010-cid-matching.ts`): the
    // detail returns `content_id: "<id>"` **with** brackets while the body writes
    // `cid:<id>` **without** them. So this is not hypothetical sender variance — it is
    // the shape the real API sends, and without the normalisation every real inline
    // image fails to match and inlining is silently inert.
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      {
        html: '<img src="cid:logo@example.test">',
        attachments: [INLINE({ contentId: '<logo@example.test>' })],
      },
      fetcher,
    )

    expect(result.html).toBe(`<img src="${PNG_DATA_URI}">`)
    expect(result.skipped).toEqual([])
  })

  it('matches when both sides carry the brackets', async () => {
    // The mirror case, so the normalisation cannot be accidentally one-sided.
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      {
        html: '<img src="cid:<logo@example.test>">',
        attachments: [INLINE({ contentId: '<logo@example.test>' })],
      },
      fetcher,
    )

    expect(result.html).toBe(`<img src="${PNG_DATA_URI}">`)
  })

  it('decodes percent-escaped characters in the cid reference', async () => {
    // A quoted-printable body can arrive with the `@` escaped; the content id is not.
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      { html: '<img src="cid:logo%40example.test">', attachments: [INLINE()] },
      fetcher,
    )

    expect(result.html).toBe(`<img src="${PNG_DATA_URI}">`)
  })

  it('leaves other attributes on the img element intact', async () => {
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      {
        html: '<img width="20" height="10" style="border:0" src="cid:logo@example.test" alt="Logo">',
        attachments: [INLINE()],
      },
      fetcher,
    )

    expect(result.html).toContain('width="20"')
    expect(result.html).toContain('alt="Logo"')
    expect(result.html).toContain(PNG_DATA_URI)
  })

  it('does not re-read the base64 it just injected', async () => {
    // `0xb2 0xb7` encodes to `src=`, so the inlined attribute's own text contains the
    // literal `src="` — a second image would then sit inside something that looks like
    // an attribute if the implementation re-scanned its own output. Asserted from both
    // ends: the hostile payload survives byte-for-byte, and the second image still
    // resolves to its own bytes rather than being swallowed.
    const TRICKY = new Uint8Array([0xb2, 0xb7])
    const fetcher = recordingFetch({ bytes: { 'ra-a': TRICKY, 'ra-b': PNG_BYTES } })

    const result = await inlineCidImages(
      {
        html: '<img src="cid:a@x.test"><img src="cid:b@x.test">',
        attachments: [
          INLINE({ id: 'ra-a', contentId: 'a@x.test' }),
          INLINE({ id: 'ra-b', contentId: 'b@x.test' }),
        ],
      },
      fetcher,
    )

    // `src=` is the base64 of those two bytes, verified rather than derived by hand.
    expect(result.html).toBe(
      '<img src="data:image/png;base64,src="><img src="data:image/png;base64,iVBORw==">',
    )
    expect(result.skipped).toEqual([])
    expect(result.inlined).toHaveLength(2)
  })
})

// --------------------------------------------------------------- the skip rules

describe('inline images · the 5 MB ceiling', () => {
  it('skips an attachment the API already reports as over the ceiling', async () => {
    // `size` is metadata we get before downloading, so an oversized image must not
    // cost a 5 MB round trip either.
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      {
        html: '<img src="cid:big@example.test">',
        attachments: [INLINE({ id: 'ra-big', contentId: 'big@example.test', size: INLINE_IMAGE_MAX_BYTES + 1 })],
      },
      fetcher,
    )

    expect(result.html).toBe('<img src="cid:big@example.test">')
    expect(result.inlined).toEqual([])
    expect(result.skipped).toEqual([
      { contentId: 'big@example.test', attachmentId: 'ra-big', reason: 'too-large' },
    ])
    expect(fetcher.asked).toEqual([])
  })

  it('skips an oversized image the metadata under-reported', async () => {
    // The declared size is a hint, not a guarantee: a body that turns out bigger
    // than 5 MB must be refused after the fact as well, or the archive takes the
    // whole thing.
    const fetcher = recordingFetch({ body: new Uint8Array(INLINE_IMAGE_MAX_BYTES + 1) })

    const result = await inlineCidImages(
      { html: '<img src="cid:big@example.test">', attachments: [INLINE({ id: 'ra-big', contentId: 'big@example.test', size: 68 })] },
      fetcher,
    )

    expect(result.html).toBe('<img src="cid:big@example.test">')
    expect(result.skipped).toEqual([
      { contentId: 'big@example.test', attachmentId: 'ra-big', reason: 'too-large' },
    ])
  })

  it('inlines an image exactly at the ceiling', async () => {
    // The bound is "> 5 MB is skipped", so exactly 5 MB is inside it.
    const fetcher = recordingFetch({ body: new Uint8Array(INLINE_IMAGE_MAX_BYTES) })

    const result = await inlineCidImages(
      { html: '<img src="cid:edge@example.test">', attachments: [INLINE({ contentId: 'edge@example.test' })] },
      fetcher,
    )

    expect(result.skipped).toEqual([])
    expect(result.html?.startsWith('<img src="data:image/png;base64,')).toBe(true)
  })

  it('encodes a payload larger than one chunk without corrupting it', async () => {
    // `toBase64` converts in 0x8000-byte chunks because `String.fromCharCode(...bytes)`
    // overflows the argument limit on a large image. A 5 MB image therefore crosses that
    // boundary ~160 times, and a bug in the chunk arithmetic (an off-by-one, a dropped
    // tail) would still produce valid-looking base64 — so the assertion is that the
    // decoded payload is byte-identical, not that the prefix looks right.
    const size = 70_000 // > 2 chunks at 0x8000, small enough to stay fast
    const body = new Uint8Array(size)
    for (let index = 0; index < size; index += 1) body[index] = index % 256
    const fetcher = recordingFetch({ body })

    const result = await inlineCidImages(
      { html: '<img src="cid:chunky@example.test">', attachments: [INLINE({ contentId: 'chunky@example.test' })] },
      fetcher,
    )

    const match = /base64,([A-Za-z0-9+/=]+)"/.exec(result.html ?? '')
    expect(match).not.toBeNull()
    const decoded = Buffer.from(match?.[1] ?? '', 'base64')
    expect(decoded.length).toBe(size)
    // Byte-for-byte, so a dropped or duplicated chunk cannot pass.
    expect(Buffer.compare(decoded, Buffer.from(body))).toBe(0)
  })
})

// ------------------------------------------------------------ the failure rules

describe('inline images · a failed download does not cost the body', () => {
  it('keeps the cid reference and marks the skip when the download fails', async () => {
    const fetcher = recordingFetch({ failFor: ['ra-logo'] })

    const result = await inlineCidImages(
      { html: '<p>keep me</p><img src="cid:logo@example.test">', attachments: [INLINE()] },
      fetcher,
    )

    // The body survives untouched apart from the image that could not be replaced.
    expect(result.html).toBe('<p>keep me</p><img src="cid:logo@example.test">')
    expect(result.skipped).toEqual([
      { contentId: 'logo@example.test', attachmentId: 'ra-logo', reason: 'failed' },
    ])
  })

  it('keeps the reference when the fetcher throws a non-AppError', async () => {
    // A transport that explodes with a plain Error must not escape: the caller is
    // mid-archive, and letting this throw would fail the whole mail.
    const result = await inlineCidImages(
      { html: '<img src="cid:logo@example.test">', attachments: [INLINE()] },
      {
        async fetch() {
          throw new Error('kaboom')
        },
      },
    )

    expect(result.html).toBe('<img src="cid:logo@example.test">')
    expect(result.skipped[0]?.reason).toBe('failed')
  })

  it('inlines the images that work even when one of them fails', async () => {
    // Per-image isolation: one bad part must not blank the others.
    const fetcher = recordingFetch({ failFor: ['ra-bad'] })

    const result = await inlineCidImages(
      {
        html: '<img src="cid:good@x.test"><img src="cid:bad@x.test">',
        attachments: [
          INLINE({ id: 'ra-good', contentId: 'good@x.test' }),
          INLINE({ id: 'ra-bad', contentId: 'bad@x.test' }),
        ],
      },
      fetcher,
    )

    expect(result.html).toBe(`<img src="${PNG_DATA_URI}"><img src="cid:bad@x.test">`)
    expect(result.inlined).toHaveLength(1)
    expect(result.skipped).toHaveLength(1)
  })
})

// -------------------------------------------------------- what must not be touched

describe('inline images · remote images are not rewritten', () => {
  it('leaves an http(s) image reference verbatim and never fetches it', async () => {
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      {
        html: '<img src="https://tracker.example.test/pixel.gif"><img src="http://cdn.example.test/a.png">',
        attachments: [INLINE()],
      },
      fetcher,
    )

    expect(result.html).toBe(
      '<img src="https://tracker.example.test/pixel.gif"><img src="http://cdn.example.test/a.png">',
    )
    expect(result.inlined).toEqual([])
    expect(fetcher.asked).toEqual([])
  })

  it('leaves an unrelated relative src alone', async () => {
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      { html: '<img src="/notifications/badge.png">', attachments: [INLINE()] },
      fetcher,
    )

    expect(result.html).toBe('<img src="/notifications/badge.png">')
    expect(fetcher.asked).toEqual([])
  })

  it('leaves a cid that matches no attachment alone', async () => {
    // A body can reference a part that was not delivered. Nothing to inline, and
    // the placeholder is the renderer's business, so the reference stays.
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      { html: '<img src="cid:nobody@example.test">', attachments: [INLINE()] },
      fetcher,
    )

    expect(result.html).toBe('<img src="cid:nobody@example.test">')
    expect(result.skipped).toEqual([])
    expect(fetcher.asked).toEqual([])
  })

  it('does nothing to a body with no images at all', async () => {
    const fetcher = recordingFetch()

    const result = await inlineCidImages(
      { html: '<p>plain body with a cid: mention in text</p>', attachments: [] },
      fetcher,
    )

    expect(result.html).toBe('<p>plain body with a cid: mention in text</p>')
    expect(result.inlined).toEqual([])
    expect(result.skipped).toEqual([])
  })

  it('returns a null body unchanged', async () => {
    // A mail with no HTML part is normal; the inliner must not invent one.
    const result = await inlineCidImages({ html: null, attachments: [INLINE()] }, recordingFetch())

    expect(result.html).toBeNull()
    expect(result.inlined).toEqual([])
  })
})

// ---------------------------------------------------------------- the factory

describe('inline images · the HTTP fetcher', () => {
  /** A `fetch`-shaped stub. Declared inline so the production module stays fetch-free. */
  function response(
    body: Uint8Array,
    init: { ok?: boolean; status?: number } = {},
  ): InlineImageHttpResponse {
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      // Copied into a fresh buffer: `body.buffer` is `ArrayBufferLike`, which the
      // response shape deliberately narrows to `ArrayBuffer`.
      arrayBuffer: async () => body.slice().buffer as ArrayBuffer,
    }
  }

  /** A resolver that records what it was asked and answers with a fixed URL. */
  function resolver(url = 'https://signed.example.test/logo.png?sig=abc') {
    const asked: { resendEmailId: string; attachmentId: string }[] = []
    return {
      asked,
      resolveUrl: async (resendEmailId: string, attachmentId: string) => {
        asked.push({ resendEmailId, attachmentId })
        return { downloadUrl: url }
      },
    }
  }

  it('resolves the signed URL through the provider, then downloads it', async () => {
    // The embedded ref has no `download_url` at all (V-001 §4), so the URL has to be
    // obtained from the attachment endpoint; the fetcher's job is to sequence that.
    const seen: string[] = []
    const urls = resolver()
    const inliner = createInlineImageInliner({
      fetch: async (url) => {
        seen.push(url)
        return response(PNG_BYTES)
      },
      resolveUrl: urls.resolveUrl,
    })

    const bytes = await inliner.fetch(INLINE(), { resendEmailId: 're-1' })

    expect(bytes).toEqual(PNG_BYTES)
    expect(urls.asked).toEqual([{ resendEmailId: 're-1', attachmentId: 'ra-logo' }])
    expect(seen).toEqual(['https://signed.example.test/logo.png?sig=abc'])
  })

  it('re-resolves an expired signed URL once before giving up', async () => {
    // V-008 measured that signed URLs expire. A 403 after a long sync must be
    // retried against a freshly resolved URL, not reported as a dead image.
    let resolved = 0
    const seen: string[] = []
    const inliner = createInlineImageInliner({
      fetch: async (url) => {
        seen.push(url)
        if (url.includes('stale')) return response(new Uint8Array(), { ok: false, status: 403 })
        return response(PNG_BYTES)
      },
      resolveUrl: async () => {
        resolved += 1
        return { downloadUrl: resolved === 1 ? 'https://x.test/logo.png?stale=1' : 'https://x.test/logo.png?fresh=1' }
      },
    })

    const bytes = await inliner.fetch(INLINE(), { resendEmailId: 're-1' })

    expect(bytes).toEqual(PNG_BYTES)
    expect(resolved).toBe(2)
    expect(seen).toHaveLength(2)
  })

  it('reports ATTACHMENT_FAILED when the refresh is also refused', async () => {
    const inliner = createInlineImageInliner({
      fetch: async () => response(new Uint8Array(), { ok: false, status: 403 }),
      resolveUrl: async () => ({ downloadUrl: 'https://x.test/logo.png' }),
    })

    await expect(inliner.fetch(INLINE(), { resendEmailId: 're-1' })).rejects.toMatchObject({
      code: 'ATTACHMENT_FAILED',
    })
  })

  it('bounds the number of refreshes it will try', async () => {
    // One refresh, then final: an endlessly expiring URL must not loop.
    let resolved = 0
    const inliner = createInlineImageInliner({
      fetch: async () => response(new Uint8Array(), { ok: false, status: 410 }),
      resolveUrl: async () => {
        resolved += 1
        return { downloadUrl: `https://x.test/logo.png?n=${String(resolved)}` }
      },
    })

    await expect(inliner.fetch(INLINE(), { resendEmailId: 're-1' })).rejects.toMatchObject({
      code: 'ATTACHMENT_FAILED',
    })
    expect(resolved).toBe(2)
  })

  it('does not re-resolve after a transport failure', async () => {
    // §8 buckets a dropped connection as offline/timeout, which a new URL cannot fix.
    let resolved = 0
    const inliner = createInlineImageInliner({
      fetch: async () => {
        throw new TypeError('fetch failed')
      },
      resolveUrl: async () => {
        resolved += 1
        return { downloadUrl: 'https://x.test/logo.png' }
      },
    })

    await expect(inliner.fetch(INLINE(), { resendEmailId: 're-1' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    })
    expect(resolved).toBe(1)
  })

  it('gives up on a hung request instead of stalling the round', async () => {
    // One stuck CDN would otherwise hold the sync round open forever, and the
    // scheduler refuses a second round while one is in flight.
    const inliner = createInlineImageInliner({
      fetch: () => new Promise<InlineImageHttpResponse>(() => {}),
      resolveUrl: async () => ({ downloadUrl: 'https://x.test/logo.png' }),
      timeoutMs: 10,
    })

    await expect(inliner.fetch(INLINE(), { resendEmailId: 're-1' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    })
  })
})

// ------------------------------------------------ the adapter `index.ts` actually wires
//
// Everything above injects a `fetch`-shaped stub. That leaves one seam untested: the
// exact adapter `index.ts` builds — a real `fetch` against a real HTTP server, with the
// response object reshaped by hand. The reshaping is the risk (a renamed field, a
// missing `arrayBuffer`), and only a live socket can catch it.
describe('inline images · the production fetch adapter', () => {
  const servers: Server[] = []
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
  })

  /**
   * Starts a server that serves the given routes and returns its base URL.
   *
   * `routes` maps a path to a status and body, so a 403/200 transition can be expressed
   * the same way the CDN would.
   */
  async function serve(
    routes: Record<string, { status: number; body: Buffer }>,
  ): Promise<{ baseUrl: string; requested: string[] }> {
    const requested: string[] = []
    const server = createServer((request, response) => {
      const path = (request.url ?? '/').split('?')[0] ?? '/'
      requested.push(path)
      const route = routes[path]
      if (route === undefined) {
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(route.status, { 'content-type': 'image/png' })
      response.end(route.body)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as AddressInfo
    return { baseUrl: `http://127.0.0.1:${String(port)}`, requested }
  }

  /** The adapter as `index.ts` wires it: global `fetch`, reshaped by hand. */
  function productionAdapter(resolveUrl: (emailId: string, attachmentId: string) => Promise<{ downloadUrl: string }>) {
    return createInlineImageInliner({
      resolveUrl,
      fetch: async (url) => {
        const response = await globalThis.fetch(url)
        return {
          ok: response.ok,
          status: response.status,
          arrayBuffer: async () => response.arrayBuffer(),
        }
      },
    })
  }

  it('downloads real bytes over a real socket', async () => {
    const { baseUrl, requested } = await serve({
      '/logo.png': { status: 200, body: Buffer.from(PNG_BYTES) },
    })
    const inliner = productionAdapter(async () => ({ downloadUrl: `${baseUrl}/logo.png` }))

    const bytes = await inliner.fetch(INLINE(), { resendEmailId: 're-1' })

    expect([...bytes]).toEqual([...PNG_BYTES])
    expect(requested).toEqual(['/logo.png'])
  })

  it('re-resolves the URL when the CDN answers 403', async () => {
    // The reshaped adapter must still surface `ok: false` correctly; a bug there would
    // report an expired URL as a zero-byte image rather than retrying once.
    const { baseUrl, requested } = await serve({
      '/stale.png': { status: 403, body: Buffer.from('denied') },
      '/fresh.png': { status: 200, body: Buffer.from(PNG_BYTES) },
    })
    let calls = 0
    const inliner = productionAdapter(async () => {
      calls += 1
      return { downloadUrl: `${baseUrl}/${calls === 1 ? 'stale' : 'fresh'}.png` }
    })

    const bytes = await inliner.fetch(INLINE(), { resendEmailId: 're-1' })

    expect([...bytes]).toEqual([...PNG_BYTES])
    expect(requested).toEqual(['/stale.png', '/fresh.png'])
  })

  it('reports ATTACHMENT_FAILED when the real server keeps refusing', async () => {
    const { baseUrl } = await serve({
      '/gone.png': { status: 410, body: Buffer.from('gone') },
    })
    const inliner = productionAdapter(async () => ({ downloadUrl: `${baseUrl}/gone.png` }))

    await expect(inliner.fetch(INLINE(), { resendEmailId: 're-1' })).rejects.toMatchObject({
      code: 'ATTACHMENT_FAILED',
    })
  })
})

// ------------------------------------------------- the archive-level guarantees
//
// B-05's acceptance line names `sync_status 仍 complete` as part of this file's
// coverage, so the two ingest promises are asserted here against the real repository
// rather than only in the round-level suite.
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

function archivedDetail(overrides: Partial<InboundDetail> = {}): InboundDetail {
  return {
    resendEmailId: 're-1',
    messageId: '<one@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    cc: [],
    bcc: [],
    subject: 'With an inline image',
    createdAt: '2026-11-07T11:00:00.000Z',
    html: '<p>body</p><img src="cid:logo@example.test">',
    text: 'body',
    headers: { 'message-id': '<one@example.test>' },
    receivedFor: ['a@inbox.example.test'],
    attachments: [INLINE()],
    attachmentCount: 1,
    rawDownload: null,
    ...overrides,
  }
}

function repositoryOver(database: MailDatabase) {
  return createMailRepository({ database, now: NOW })
}

function readRow(database: MailDatabase) {
  return database.prepare('SELECT * FROM received_emails WHERE resend_email_id = ?').get('re-1') as
    | Record<string, unknown>
    | undefined
}

describe('inline images · the mail is archived whether or not the image arrives', () => {
  it('keeps the mail complete with the original cid when the download fails', async () => {
    // "下载失败不阻塞入库（sync_status 仍 complete，保留原始 cid: 引用）" — asserted
    // through the repository so this file carries the whole acceptance line.
    const database = freshDatabase('mail-inline-')
    const repo = repositoryOver(database)
    const detail = archivedDetail()
    repo.saveInbound(detail)

    const inlined = await inlineCidImages(
      { html: detail.html, attachments: detail.attachments, resendEmailId: detail.resendEmailId },
      {
        async fetch() {
          throw new AppErrorException('ATTACHMENT_FAILED', 'gone')
        },
      },
    )
    repo.applyInlineImages({
      resendEmailId: detail.resendEmailId,
      html: inlined.html,
      attachments: detail.attachments,
      // Passed straight through: `InlineSkip` is the archive's own shape too.
      skipped: inlined.skipped,
    })

    const row = readRow(database)
    expect(row?.['sync_status']).toBe('complete')
    expect(String(row?.['html_body'])).toBe('<p>body</p><img src="cid:logo@example.test">')
    const attachment = database
      .prepare("SELECT download_status, error_message FROM attachments WHERE resend_attachment_id = 'ra-logo'")
      .get() as Record<string, unknown>
    expect(attachment).toMatchObject({ download_status: 'skipped', error_message: 'failed' })
  })

  it('stores the inlined body and clears the marker when the image does arrive', async () => {
    // The mirror image of the case above: the same call path, a working fetch. This is
    // what proves `applyInlineImages` actually replaces the stored body rather than
    // silently doing nothing.
    const database = freshDatabase('mail-inline-')
    const repo = repositoryOver(database)
    const detail = archivedDetail()
    repo.saveInbound(detail)

    const inlined = await inlineCidImages(
      { html: detail.html, attachments: detail.attachments, resendEmailId: detail.resendEmailId },
      { async fetch() { return PNG_BYTES } },
    )
    repo.applyInlineImages({
      resendEmailId: detail.resendEmailId,
      html: inlined.html,
      attachments: detail.attachments,
      skipped: [],
    })

    expect(String(readRow(database)?.['html_body'])).toBe(
      '<p>body</p><img src="data:image/png;base64,iVBORw==">',
    )
    const attachment = database
      .prepare("SELECT download_status FROM attachments WHERE resend_attachment_id = 'ra-logo'")
      .get() as Record<string, unknown>
    expect(attachment?.['download_status']).toBe('pending')
  })
})
