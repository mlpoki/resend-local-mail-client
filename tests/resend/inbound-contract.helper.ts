import { describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import type { InboundProvider } from '../../src/main/resend/provider'

/**
 * The receiving half of the provider contract (A-08's rule: both implementations
 * are held to the same suite).
 *
 * Shapes come from V-001, measured 2026-11-06 against a live account. The cases
 * that matter are the ones where a naive adapter would look right and be wrong:
 *
 *  - `listInbound` **does not** carry `html` / `text` / `headers`, so a caller that
 *    wants a body must call `getInbound`. An adapter that invented empty bodies on
 *    the list would make every synced mail look blank.
 *  - `received_for` is the catch-all landing address and is **absent from list
 *    items**; only details have it.
 *  - `content_disposition` on the embedded attachment list is a raw DB string and
 *    can be `null`, so the adapter normalises it once to `inline | attachment`.
 *  - The SDK resolves failures with `{ error }` instead of rejecting, so an
 *    unguarded adapter reports success with an undefined body.
 */

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AppErrorException) return error.code
    throw error
  }
  throw new Error('expected the call to reject with an AppErrorException')
}

export interface InboundContract {
  /** A provider whose account has received nothing yet. */
  empty(): InboundProvider
  /** A provider with three received mails, newest first. */
  threeMails(): InboundProvider
  /** A provider whose next call fails with a 429. */
  rateLimited(): InboundProvider
  /** A provider that never answers within its own timeout. */
  stalled(): InboundProvider
  /** A provider with one mail that carries an attachment and an inline image. */
  withAttachment(): InboundProvider
}

/** Registers every receiving case under one labelled `describe`. */
export function runInboundContract(providerName: string, contract: InboundContract): void {
  describe(`${providerName} · inbound provider contract`, () => {
    it('lists an empty account as an empty page that is not more', async () => {
      const page = await contract.empty().listInbound({})
      expect(page.items).toEqual([])
      expect(page.hasMore).toBe(false)
    })

    it('returns summaries newest first with no body fields', async () => {
      const page = await contract.threeMails().listInbound({ limit: 10 })

      expect(page.items).toHaveLength(3)
      // Newest first (V-001 §3): the sync loop depends on this to stop early.
      const timestamps = page.items.map((item) => item.createdAt)
      expect([...timestamps].sort().reverse()).toEqual(timestamps)
      // The summary shape is deliberately body-free; a caller needing a body asks
      // for the detail. Making that a compile-time guarantee is A-08's point.
      for (const item of page.items) {
        expect(Object.keys(item)).not.toContain('html')
        expect(Object.keys(item)).not.toContain('text')
      }
    })

    it('carries messageId and attachmentCount on the summary', async () => {
      // V-001 §2: both are present in the list, so threading and the attachment
      // badge need no per-mail detail call.
      const [first] = (await contract.threeMails().listInbound({})).items
      if (first === undefined) throw new Error('fixture returned no mail')

      expect(typeof first.messageId).toBe('string')
      expect(first.messageId.length).toBeGreaterThan(0)
      expect(typeof first.attachmentCount).toBe('number')
    })

    it('treats after as an exclusive cursor', async () => {
      const provider = contract.threeMails()
      const first = await provider.listInbound({ limit: 2 })
      expect(first.items).toHaveLength(2)
      expect(first.hasMore).toBe(true)

      const cursor = first.items[first.items.length - 1]?.resendEmailId
      if (cursor === undefined) throw new Error('fixture returned no cursor')
      const second = await provider.listInbound({ limit: 2, after: cursor })

      expect(second.items).toHaveLength(1)
      expect(second.hasMore).toBe(false)
      // V-001 §3: the cursor item does not repeat on the next page.
      expect(second.items.map((item) => item.resendEmailId)).not.toContain(cursor)
    })

    it('returns html, text and headers from the detail call', async () => {
      const provider = contract.threeMails()
      const [first] = (await provider.listInbound({})).items
      if (first === undefined) throw new Error('fixture returned no mail')

      const detail = await provider.getInbound(first.resendEmailId)

      expect(detail.resendEmailId).toBe(first.resendEmailId)
      expect(typeof detail.html === 'string' || detail.html === null).toBe(true)
      expect(typeof detail.text === 'string' || detail.text === null).toBe(true)
      expect(detail.headers === null || typeof detail.headers === 'object').toBe(true)
    })

    it('returns receivedFor on the detail, because the list does not carry it', async () => {
      const provider = contract.threeMails()
      const [first] = (await provider.listInbound({})).items
      if (first === undefined) throw new Error('fixture returned no mail')

      const detail = await provider.getInbound(first.resendEmailId)
      expect(Array.isArray(detail.receivedFor)).toBe(true)
      expect(detail.receivedFor.length).toBeGreaterThan(0)
    })

    it('normalises content_disposition to inline or attachment', async () => {
      const provider = contract.withAttachment()
      const [first] = (await provider.listInbound({})).items
      if (first === undefined) throw new Error('fixture returned no mail')

      const detail = await provider.getInbound(first.resendEmailId)
      expect(detail.attachments.length).toBeGreaterThan(0)
      for (const attachment of detail.attachments) {
        expect(['inline', 'attachment']).toContain(attachment.disposition)
      }
      // The inline image in the fixture is identified as inline, not defaulted to
      // `attachment`: the two are told apart by the renderer (B-05).
      expect(detail.attachments.some((attachment) => attachment.disposition === 'inline')).toBe(true)
    })

    it('exposes download URLs only through the attachment endpoint', async () => {
      // V-001 §4 is emphatic: the embedded attachment list has no download_url at
      // all, so the detail's attachment refs must not pretend to.
      const provider = contract.withAttachment()
      const [first] = (await provider.listInbound({})).items
      if (first === undefined) throw new Error('fixture returned no mail')

      const detail = await provider.getInbound(first.resendEmailId)
      for (const attachment of detail.attachments) {
        expect(Object.keys(attachment)).not.toContain('downloadUrl')
      }

      const downloadable = await provider.listInboundAttachments(first.resendEmailId)
      expect(downloadable.length).toBe(detail.attachments.length)
      for (const attachment of downloadable) {
        expect(typeof attachment.downloadUrl).toBe('string')
        expect(attachment.downloadUrl.length).toBeGreaterThan(0)
        expect(typeof attachment.expiresAt).toBe('string')
      }
    })

    it('rejects an unknown id with a typed error rather than an empty object', async () => {
      expect(await codeOf(contract.threeMails().getInbound('does-not-exist'))).toBe('UNKNOWN_ERROR')
    })

    it('maps a 429 to RATE_LIMITED so the runner can back off', async () => {
      expect(await codeOf(contract.rateLimited().listInbound({}))).toBe('RATE_LIMITED')
    })

    it('maps a stalled call to NETWORK_ERROR within its own bound', async () => {
      expect(await codeOf(contract.stalled().listInbound({}))).toBe('NETWORK_ERROR')
    })
  })
}
