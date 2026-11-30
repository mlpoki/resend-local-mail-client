import type { RawHeader } from '../../shared/schemas/mail-detail'

/**
 * What the "原始邮件头" panel is allowed to show (B-11).
 *
 * The panel exists so a user can see what the sender actually wrote — the `Message-ID` a reply
 * will thread on, the `DKIM-Signature` a deliverability question turns on. It is also the one
 * place a string that originated outside this machine reaches the renderer, which makes it the
 * place §7.1 has to be enforced: **no API Key.** A Resend key never appears in an inbound
 * message's headers, but an attacker can *name* a header `authorization`, and the panel would
 * faithfully render it. Redacting by name is what makes "the Key cannot reach the renderer"
 * true regardless of what the sender wrote.
 *
 * The list is name-based rather than value-based on purpose. A value scan would have to know
 * every key format; a name scan only has to know which headers carry credentials, signatures or
 * a session — a closed, small set.
 */

/**
 * Headers dropped from the panel.
 *
 * - **`authorization`, `x-api-key`, `x-auth-token`, `cookie`, `set-cookie`** — credentials, by
 *   construction. These are the §7.1 rule.
 * - **`dkim-signature`, `arc-seal`, `arc-message-signature`, `authentication-results`,
 *   `received-spf`** — cryptographic material and verdicts. Not secrets in the Key sense, but
 *   they are long opaque blobs whose only effect on a reader is to fill the panel, and the
 *   `b=` field of a signature is a signature *string* that a careless log could copy.
 * - **`x-envelope-from`, `return-path`, `received`** — routing traces. These name the provider's
 *   infrastructure rather than the mail, and a catch-all archive would show one's own
 *   `received_for` address in a form the sender did not choose to reveal.
 */
const REDACTED_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'cookie',
  'set-cookie',
  'dkim-signature',
  'arc-seal',
  'arc-message-signature',
  'authentication-results',
  'received-spf',
  'x-envelope-from',
  'return-path',
  'received',
])

/** Drops the redacted names. Exported so the rule has one implementation and one test. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.trim().toLowerCase()
    if (REDACTED_HEADER_NAMES.has(key)) continue
    kept[key] = value
  }
  return kept
}

/**
 * Turns stored `headers_json` into the panel's ordered list.
 *
 * Sorted by name rather than kept in insertion order: `headers_json` is a JSON object whose key
 * order came from the provider's serialisation, which is not stable across calls and carries no
 * meaning. Ordering it here means the panel does not reshuffle when a mail is re-synced.
 *
 * A blank value is dropped. `Subject: ` with nothing after it is a header the sender did not
 * really set, and rendering `subject` with an empty cell makes the panel look broken.
 */
export function buildRawHeaders(headers: Record<string, string> | null): RawHeader[] {
  if (headers === null) return []

  return Object.entries(redactHeaders(headers))
    .map(([name, value]) => ({ name, value: typeof value === 'string' ? value.trim() : '' }))
    .filter((header) => header.value.length > 0)
    .sort((left, right) => left.name.localeCompare(right.name))
}
