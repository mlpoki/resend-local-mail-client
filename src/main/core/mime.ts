/**
 * The text normalisations that happen on the way into the archive (B-03).
 *
 * Two rules from `docs/v1-scope.md` live here and nowhere else, so there is one
 * implementation to test:
 *
 *  1. **`search_text`** (§6.2): the plain text body when there is one, otherwise
 *     the HTML with its tags stripped. It is what `email_fts` indexes, so every
 *     mistake here is a mail the user cannot find rather than a rendering glitch.
 *  2. **Recipient addresses** (§6.1 / §4): stored lower-cased because
 *     `email_recipients.address` is the grouping key for `address.list`, with the
 *     original casing kept only for display. One mixed-case row would split an
 *     address into two entries in the inbox filter.
 *
 * `from` needs the same parsing, except that its display name is shown verbatim:
 * measured 2026-11-06 (V-001 §2), every real sample was a bare address, so the
 * `Name <addr>` branch is the one that must not assume it never happens.
 */

/**
 * Removes `<script>` / `<style>` elements *with their contents*.
 *
 * A bare `replace(/<[^>]+>/g, '')` leaves CSS and JavaScript in the text, so a
 * search for a selector or a variable name would match unrelated mail. This is
 * the whole reason the function is not a one-liner.
 */
const NON_CONTENT_ELEMENTS = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

/** Any remaining tag, including a self-closing one. */
const TAGS = /<[^>]*>/g

/** Named entities worth decoding: the ones that appear in real mail bodies. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
}

/**
 * Decodes one numeric or named entity.
 *
 * `String.fromCodePoint` throws `RangeError` outside the Unicode range (negative,
 * > 0x10FFFF, or a lone surrogate), and mail bodies are attacker-controlled: `&#x110000;`
 * is a perfectly valid thing for a sender to write. A throw here would escape
 * `saveInbound` and fail that mail on *every* subsequent pass, so an out-of-range code
 * point is left as the literal source text — the same treatment an unrecognised named
 * entity already gets.
 */
function decodeEntities(text: string): string {
  const codePoint = (value: number): string | null => {
    if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) return null
    // A lone surrogate is not a scalar value.
    if (value >= 0xd800 && value <= 0xdfff) return null
    return String.fromCodePoint(value)
  }

  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const decoded = codePoint(Number.parseInt(body.slice(2), 16))
      return decoded ?? match
    }
    if (body.startsWith('#')) {
      const decoded = codePoint(Number.parseInt(body.slice(1), 10))
      return decoded ?? match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

/**
 * HTML to searchable plain text.
 *
 * Order matters and is not arbitrary: tags are stripped *before* entities are
 * decoded, so a body that says `&lt;b&gt;` is searchable as the literal `<b>` the
 * sender typed rather than being re-stripped as if it were markup. Whitespace is
 * collapsed last, because a sentence wrapped across source lines must still match
 * a contiguous query.
 */
export function htmlToText(html: string): string {
  const withoutNonContent = html.replace(NON_CONTENT_ELEMENTS, ' ')
  // A tag becomes a space, not nothing: `<p>a</p><p>b</p>` is two words, and
  // joining them into `ab` would invent a token nobody sent.
  const withoutTags = withoutNonContent.replace(TAGS, ' ')
  return decodeEntities(withoutTags).replace(/\s+/g, ' ').trim()
}

export interface BodyParts {
  text: string | null
  html: string | null
}

/**
 * The value for `received_emails.search_text`.
 *
 * A whitespace-only `text` part counts as absent. A `text/plain` part that holds
 * only a newline is common in machine-generated mail, and preferring it over a
 * real HTML body would leave the mail with an empty index entry — findable by
 * nothing at all.
 */
export function searchTextOf(parts: BodyParts): string {
  const text = parts.text?.trim() ?? ''
  if (text.length > 0) return text
  const html = parts.html ?? ''
  return html.length > 0 ? htmlToText(html) : ''
}

export interface ParsedAddress {
  /** Lower-cased, trimmed. This is what goes into the database. */
  address: string
  /** As written by the sender, quotes removed. `null` for a bare address. */
  displayName: string | null
}

/**
 * Splits `Name <addr>` into its parts.
 *
 * Deliberately not a full RFC 5322 parser: the measured shapes are a bare address
 * or `Name <addr>`, and a hand-rolled parser that pretends to handle quoted
 * commas, comments and group syntax would be wrong in ways nobody tests. What it
 * does handle is the quoting Resend actually emits for a name containing a comma.
 */
export function splitAddress(raw: string): ParsedAddress {
  const value = raw.trim()
  const angled = /^(.*?)<([^<>]*)>\s*$/.exec(value)
  if (angled !== null) {
    const name = (angled[1] ?? '').trim().replace(/^"(.*)"$/s, '$1').trim()
    return {
      address: (angled[2] ?? '').trim().toLowerCase(),
      displayName: name.length > 0 ? name : null,
    }
  }
  return { address: value.toLowerCase(), displayName: null }
}

/** One stored recipient row. `kind` mirrors `email_recipients.kind`'s CHECK. */
export interface NormalisedRecipient {
  address: string
  kind: 'to' | 'cc' | 'bcc'
}

export interface RecipientInput {
  to: readonly string[]
  cc: readonly string[]
  bcc: readonly string[]
  /**
   * The catch-all landing address(es) from `received_for`.
   *
   * V-001 §2: this is the address the message actually arrived for, whereas `to`
   * is a header the *sender* wrote. When present, `received_for` is what the
   * inbox filter must group on — otherwise one channel splits across whatever
   * each sender happened to address.
   */
  receivedFor?: readonly string[] | undefined
}

/**
 * Turns the provider's address lists into rows for `email_recipients`.
 *
 * Deduplicated on `(address, kind)` because that is the table's primary key: a
 * duplicate would make the insert fail and take the whole mail down with it. The
 * same address under `to` and `cc` is kept as two rows — it is two facts, and
 * dropping one would make "was I in cc?" unanswerable.
 */
export function normaliseRecipients(input: RecipientInput): NormalisedRecipient[] {
  const receivedFor = (input.receivedFor ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0)

  const groups: ReadonlyArray<{ kind: NormalisedRecipient['kind']; values: readonly string[] }> =
    receivedFor.length > 0
      ? [
          { kind: 'to', values: receivedFor },
          // `cc` / `bcc` are still recorded: they are facts about the message even
          // when the landing address is what the filter groups on.
          { kind: 'cc', values: input.cc },
          { kind: 'bcc', values: input.bcc },
        ]
      : [
          { kind: 'to', values: input.to },
          { kind: 'cc', values: input.cc },
          { kind: 'bcc', values: input.bcc },
        ]

  const seen = new Set<string>()
  const rows: NormalisedRecipient[] = []
  for (const group of groups) {
    for (const raw of group.values) {
      const address = splitAddress(raw).address
      if (address.length === 0) continue
      const key = `${group.kind}\u0000${address}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ address, kind: group.kind })
    }
  }
  return rows
}
