/**
 * Narrow follow-up to v009: why did `content_id` not match the body's `cid:` value?
 *
 * `inlineCidImages` matches the two, so a mismatch there means real mail would keep its
 * `cid:` references forever and B-05 would be silently inert. This prints a
 * *character-class* description of both values rather than the values themselves —
 * enough to diagnose encoding/casing/bracket differences without leaking content.
 *
 *   pnpm exec tsx spikes/v010-cid-matching.ts
 */
import { Resend } from 'resend'
import { applyEnvFile, requireApiKey } from './lib'

applyEnvFile('.env.local')

interface AttachmentLike {
  id: string
  content_type?: string | null
  content_id?: string | null
  content_disposition?: string | null
}

/**
 * Describes a string without revealing it: length, and a per-character class.
 *
 * `@` and `.` are kept because a content id is conventionally an addr-spec, and knowing
 * whether one is present is the whole question.
 */
function describe(value: string): string {
  const classes = [...value]
    .slice(0, 64)
    .map((character) => {
      if (/[a-z]/.test(character)) return 'a'
      if (/[A-Z]/.test(character)) return 'A'
      if (/[0-9]/.test(character)) return '9'
      if (character === '@') return '@'
      if (character === '.') return '.'
      if (character === '-') return '-'
      if (character === '_') return '_'
      if (character === '<') return '<'
      if (character === '>') return '>'
      if (character === ' ') return 'SP'
      if (character === '%') return 'PCT'
      return '?'
    })
    .join('')
  return `len=${String(value.length)} classes=${classes}`
}

async function main(): Promise<void> {
  const client = new Resend(requireApiKey())

  const page = await client.emails.receiving.list({ limit: 100 })
  const rows = page.data?.data ?? []

  for (const row of rows) {
    const detail = (
      await client.emails.receiving.get(row.id, { html_format: 'cid' })
    ).data as { html?: string | null; attachments?: AttachmentLike[] | null } | null
    if (detail === null) continue

    const inline = (detail.attachments ?? []).filter((a) => (a.content_id ?? '').length > 0)
    if (inline.length === 0) continue

    const body = detail.html ?? ''
    // Every `cid:` value the body references, with its surrounding context kept minimal.
    const referenced = [...body.matchAll(/src\s*=\s*"([^"]+)"/gi)]
      .map((match) => match[1] ?? '')
      .filter((value) => /^cid:/i.test(value))
      .map((value) => value.slice(4))

    console.log(`mail: referenced cid count = ${String(referenced.length)}`)
    for (const [index, value] of referenced.entries()) {
      console.log(`  body cid[${String(index)}]: ${describe(value)}`)
    }
    for (const attachment of inline) {
      const contentId = attachment.content_id ?? ''
      console.log(`  content_id:      ${describe(contentId)}`)
      console.log(`    disposition=${attachment.content_disposition ?? 'null'} type=${attachment.content_type ?? 'null'}`)
      const exact = referenced.some((value) => value === contentId)
      const trimmed = referenced.some((value) => value.trim().toLowerCase() === contentId.trim().toLowerCase())
      console.log(`    exact match=${String(exact)} case-insensitive match=${String(trimmed)}`)
    }
    return
  }
  console.log('no mail with an inline attachment found')
}

await main()
