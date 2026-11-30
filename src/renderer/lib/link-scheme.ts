/**
 * The URL schemes a mail-body link may use, in one place.
 *
 * Two modules ask about this and they are asking *different questions about the same string* —
 * which is why the comment used to justify having two copies:
 *
 *  - `sanitize.ts` decides whether to keep an `href` at all. A dropped `href` leaves the link's
 *    text in the body, unclickable.
 *  - `frame-document.ts`'s `isOpenableLink` decides whether the OS may be asked to act on it once
 *    the user has confirmed.
 *
 * Those are genuinely separate decisions, and either could change without the other. What was not
 * separate is the *allowlist itself*: both spelled `/^(?:https?|mailto):/i` byte for byte. Two
 * literals that must stay equal, in two files, is a drift waiting to happen — the day one gains
 * `tel:` the frame would keep a `tel:` link the OS path then refused, and the click would do
 * nothing with no explanation.
 *
 * So the set lives here and the two call sites keep their own reasoning.
 */
export const SAFE_LINK_SCHEME = /^(?:https?|mailto):/i

/** Whether `href` uses one of the allowed schemes. Trims first: mail headers carry whitespace. */
export function hasSafeLinkScheme(href: string): boolean {
  return SAFE_LINK_SCHEME.test(href.trim())
}
