import { describe, expect, it } from 'vitest'
import { createFakeProvider } from '../../src/main/resend/fake-provider'
import { runInboundContract } from './inbound-contract.helper'

/**
 * The fake half of the receiving contract.
 *
 * The fake exists so `core/sync` can be exercised without the network (B-02), and
 * it is held to the same suite as the SDK adapter so a behaviour only one of them
 * got right cannot hide behind the other — the same rule A-08 set for domains.
 *
 * `createFakeProvider` models the awkward measured shapes rather than the happy
 * path: the summary has no body, `received_for` only exists on details, and the
 * embedded attachment refs carry no download URL.
 */

const THREE_MAILS = [
  {
    resendEmailId: 're-mail-3',
    messageId: '<three@example.test>',
    from: 'Carol <Carol@Example.Test>',
    to: ['a@inbox.example.test'],
    subject: 'Newest',
    createdAt: '2026-11-07T12:00:00.000Z',
    text: 'newest body',
  },
  {
    resendEmailId: 're-mail-2',
    messageId: '<two@example.test>',
    from: 'bob@example.test',
    to: ['b@inbox.example.test'],
    subject: 'Middle',
    createdAt: '2026-11-07T11:00:00.000Z',
    html: '<p>middle <b>body</b></p>',
  },
  {
    resendEmailId: 're-mail-1',
    messageId: '<one@example.test>',
    from: 'alice@example.test',
    to: ['a@inbox.example.test'],
    subject: 'Oldest',
    createdAt: '2026-11-07T10:00:00.000Z',
    text: 'oldest body',
  },
]

runInboundContract('fake', {
  empty: () => createFakeProvider(),
  threeMails: () => createFakeProvider({ inbound: THREE_MAILS }),
  rateLimited: () =>
    createFakeProvider({ failNext: { statusCode: 429, message: 'Too many requests' } }),
  stalled: () => createFakeProvider({ stallMs: 5_000, timeoutMs: 25 }),
  withAttachment: () =>
    createFakeProvider({
      inbound: [
        {
          resendEmailId: 're-mail-att',
          messageId: '<att@example.test>',
          from: 'sender@example.test',
          to: ['a@inbox.example.test'],
          subject: 'With parts',
          createdAt: '2026-11-07T12:00:00.000Z',
          text: 'body with parts',
          attachments: [
            {
              id: 'ra-inline',
              filename: 'logo.png',
              size: 68,
              contentType: 'image/png',
              contentId: 'sample-inline-image',
              disposition: null,
            },
            {
              id: 'ra-file',
              filename: 'notes.txt',
              size: 28,
              contentType: 'text/plain',
              contentId: null,
              disposition: 'attachment',
            },
          ],
        },
      ],
    }),
})

describe('fake · inbound shapes', () => {
  it('models content_disposition arriving as null, and normalises it to inline', async () => {
    // V-001 §4 measured `content_disposition` as `string | null` on the embedded
    // list, i.e. raw DB values. A fixture that always supplied a literal would let
    // an adapter that skips normalisation pass the contract.
    const provider = createFakeProvider({
      inbound: [
        {
          resendEmailId: 're-null',
          from: 'sender@example.test',
          to: ['a@inbox.example.test'],
          subject: 'Image',
          createdAt: '2026-11-07T12:00:00.000Z',
          // No disposition given at all: the fake defaults to null internally.
          attachments: [
            {
              id: 'ra-1',
              filename: 'pic.png',
              size: 10,
              contentType: 'image/png',
              contentId: 'cid-1',
            },
          ],
        },
      ],
    })

    const detail = await provider.getInbound('re-null')
    // A `content_id` present means it is an inline image; that is the rule the
    // fixture encodes so the null case cannot silently become `attachment`.
    expect(detail.attachments[0]?.disposition).toBe('inline')
  })

  it('falls back to attachment for a null disposition with no content id', async () => {
    const provider = createFakeProvider({
      inbound: [
        {
          resendEmailId: 're-null-2',
          from: 'sender@example.test',
          to: ['a@inbox.example.test'],
          subject: 'File',
          createdAt: '2026-11-07T12:00:00.000Z',
          attachments: [
            { id: 'ra-2', filename: 'doc.pdf', size: 20, contentType: 'application/pdf', contentId: null },
          ],
        },
      ],
    })

    const detail = await provider.getInbound('re-null-2')
    expect(detail.attachments[0]?.disposition).toBe('attachment')
  })

  it('reports rawDownload only when the API would have one', async () => {
    // The detail's `raw` field is optional in the SDK types and absent in some
    // responses; a fake that always supplied it would hide a null-handling bug.
    const provider = createFakeProvider({
      inbound: [
        {
          resendEmailId: 're-raw',
          from: 'sender@example.test',
          to: ['a@inbox.example.test'],
          subject: 'No raw',
          createdAt: '2026-11-07T12:00:00.000Z',
        },
      ],
    })

    expect((await provider.getInbound('re-raw')).rawDownload).toBeNull()
  })

  it('lets the caller inject a detail failure for one specific mail', async () => {
    // B-02's central case: "第 2 封 get 抛错时该条 failed，其余成功". Without a
    // per-id injection the runner test could only fail the whole page.
    const provider = createFakeProvider({
      inbound: THREE_MAILS,
      failGetFor: { 're-mail-2': { statusCode: 500, message: 'boom' } },
    })

    const page = await provider.listInbound({})
    expect(page.items).toHaveLength(3)
    await expect(provider.getInbound('re-mail-1')).resolves.toMatchObject({
      resendEmailId: 're-mail-1',
    })
    await expect(provider.getInbound('re-mail-2')).rejects.toMatchObject({ code: 'UNKNOWN_ERROR' })
  })

  it('lets the caller inject a single page failure so the retry budget can be tested', async () => {
    // B-02: "单页 429 三次后本轮标 sync_state='failed'". That needs the failure to
    // persist across the three retries, not to clear after the first one.
    const provider = createFakeProvider({
      inbound: THREE_MAILS,
      failListTimes: { count: 99, failure: { statusCode: 429, message: 'Too many requests' } },
    })

    await expect(provider.listInbound({})).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    await expect(provider.listInbound({})).rejects.toMatchObject({ code: 'RATE_LIMITED' })
  })
})
