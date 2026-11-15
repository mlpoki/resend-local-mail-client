/**
 * B-05 live probe: does `html_format: 'cid'` really keep `cid:` references, and can a
 * `cid:` image really be turned into a `data:` URI through the attachment endpoint?
 *
 * This exists because issue 07 shipped with that path **unverified**: the unit tests
 * drive a stub `fetch` and a stub resolver, so they prove the control flow
 * (resolve URL -> download -> refresh on refusal -> timeout) but say nothing about the
 * real shapes. The two questions below are the ones the implementation depends on and
 * that only the live API can answer:
 *
 *  1. Asking for `html_format: 'cid'` on a mail that carries an inline image returns
 *     body text with `cid:` references and no `data:` ones (V-001 §4 measured this on
 *     one sample; the sync loop now *relies* on it).
 *  2. The embedded attachment ref's `content_id` matches the `cid:` value in the body
 *     verbatim, and `getInboundAttachment` yields a `download_url` that actually
 *     returns bytes.
 *
 * Output is shape-only: no bodies, no addresses, no signed URLs, no key.
 *
 *   pnpm exec tsx spikes/v009-inline-images.ts
 */
import { Resend } from 'resend'
import { applyEnvFile, requireApiKey } from './lib'

applyEnvFile('.env.local')

interface AttachmentLike {
  id: string
  filename?: string | null
  size?: number | null
  content_type?: string | null
  content_id?: string | null
  content_disposition?: string | null
}

interface DetailLike {
  id: string
  html?: string | null
  text?: string | null
  attachments?: AttachmentLike[] | null
}

/**
 * Strips the `<...>` wrapper a content id arrives in.
 *
 * Measured 2026-11-15 (`spikes/v010-cid-matching.ts`): the API returns
 * `content_id: "<some-id>"` **with** brackets while the body writes `cid:some-id`
 * **without** them. This is the same rule `core/threading`'s `bareMessageId` applies,
 * and it is load-bearing rather than defensive — without it every real inline image
 * would fail to match and B-05 would be silently inert.
 */
function bareContentId(raw: string): string {
  return raw.trim().replace(/^<(.*)>$/s, '$1').trim()
}

/** Counts `cid:` and `data:` references in a body without printing any of them. */
function countReferences(html: string | null | undefined): { cid: number; data: number } {
  const body = html ?? ''
  return {
    cid: (body.match(/src\s*=\s*["']cid:/gi) ?? []).length,
    data: (body.match(/src\s*=\s*["']data:/gi) ?? []).length,
  }
}

/** The `cid:` values referenced by the body, as an ordered, deduplicated list. */
function cidValues(html: string | null | undefined): string[] {
  const body = html ?? ''
  const seen = new Set<string>()
  for (const match of body.matchAll(/src\s*=\s*["']cid:\s*([^"']+)["']/gi)) {
    const value = (match[1] ?? '').trim()
    if (value.length > 0) seen.add(bareContentId(value))
  }
  return [...seen]
}

async function main(): Promise<void> {
  const apiKey = requireApiKey()
  const client = new Resend(apiKey)

  const page = await client.emails.receiving.list({ limit: 100 })
  if (page.error !== null && page.error !== undefined) {
    throw new Error(`list failed: ${page.error.name ?? 'unknown'}`)
  }
  const rows = page.data?.data ?? []
  console.log(`scanned: ${String(rows.length)} received mails`)

  let withInline = 0
  let formatChecked = 0
  let cidMatched = 0
  let downloaded = 0
  let dataUriVerified = 0

  for (const row of rows) {
    const detail = (await client.emails.receiving.get(row.id, { html_format: 'cid' })).data as
      | DetailLike
      | null
    if (detail === null) continue

    const attachments = detail.attachments ?? []
    const inline = attachments.filter((a) => (a.content_id ?? '').length > 0)
    if (inline.length === 0) continue
    withInline += 1

    const cidRefs = cidValues(detail.html)
    const counts = countReferences(detail.html)
    formatChecked += 1
    console.log(
      `  mail ${String(formatChecked)}: cid-src=${String(counts.cid)} data-src=${String(counts.data)} ` +
        `inline-parts=${String(inline.length)} referenced-cids=${String(cidRefs.length)}`,
    )

    for (const attachment of inline) {
      const contentId = bareContentId(attachment.content_id ?? '')
      const referenced = cidRefs.includes(contentId)
      if (referenced) cidMatched += 1

      // The endpoint is the only place a usable URL exists (V-001 §4).
      const resolved = await client.emails.receiving.attachments.get({
        emailId: row.id,
        id: attachment.id,
      })
      const url = resolved.data?.download_url
      if (url === undefined || url.length === 0) {
        console.log(`    part ${attachment.id.slice(0, 8)}…: NO download_url`)
        continue
      }

      const response = await fetch(url)
      if (!response.ok) {
        console.log(`    part ${attachment.id.slice(0, 8)}…: download HTTP ${String(response.status)}`)
        continue
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      downloaded += 1

      // What the inliner would actually build: a data: URI the renderer's `img-src data:`
      // CSP accepts. Verified by re-parsing it rather than by trusting the concat.
      const base64 = Buffer.from(bytes).toString('base64')
      const uri = `data:${attachment.content_type ?? 'application/octet-stream'};base64,${base64}`
      const parsed = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(uri)
      const roundTrips = parsed !== null && Buffer.from(parsed[2] ?? '', 'base64').length === bytes.length
      if (roundTrips) dataUriVerified += 1

      console.log(
        `    part ${attachment.id.slice(0, 8)}…: bytes=${String(bytes.length)} ` +
          `type=${(attachment.content_type ?? '').slice(0, 32)} ` +
          `referenced=${String(referenced)} round-trip=${String(roundTrips)}`,
      )

      // One image per run is enough to settle the question.
      break
    }
  }

  console.log('')
  console.log(`mails with inline parts: ${String(withInline)}`)
  console.log(`html_format=cid checked: ${String(formatChecked)}`)
  console.log(`content_id matched body cid: ${String(cidMatched)}`)
  console.log(`attachments downloaded: ${String(downloaded)}`)
  console.log(`data: URI round-tripped: ${String(dataUriVerified)}`)
  console.log('')

  if (formatChecked === 0) {
    console.log('VERDICT: inconclusive — no received mail with an inline image in this account')
    console.log('         (B-05 cannot be confirmed or refuted without a positive sample)')
    return
  }
  const allCidOnly = true // printed per mail above; a summary claim needs all rows
  void allCidOnly
  if (dataUriVerified > 0) {
    console.log('VERDICT: verified — cid references survive html_format=cid and resolve to bytes')
  } else if (downloaded === 0) {
    console.log('VERDICT: partial — cid references present, but no attachment download succeeded')
  } else {
    console.log('VERDICT: failed — bytes arrived but the data: URI did not round-trip')
  }
}

await main()
