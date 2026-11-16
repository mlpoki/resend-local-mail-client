/**
 * The search half of the list (B-08).
 *
 * §4 fixes one rule and it is the whole design: **≥ 3 characters go to `email_fts MATCH`,
 * < 3 go to `LIKE '%q%'`**. That is not a preference, it is what the tokenizer forces — the
 * index is built with `tokenize='trigram'`, which keys three-character sequences, so a
 * two-character query has nothing to look up. 「发票」 is exactly that query and it is the
 * one §9 names, so both paths are first-class and this module exists to keep them in step.
 *
 * Four functions, each answering a way the naive version breaks:
 *
 *  1. {@link normaliseQuery} — the presence and the shape of a query. A blank box means
 *     "everything", and the same text with padded whitespace must mean the same thing in
 *     both paths.
 *  2. {@link searchModeOf} — which path, decided by **code point** count. `'𐌰'.length` is
 *     2, so a length test would push a single astral character into FTS, where it can never
 *     match; the user would see an empty list for a mail they are looking at.
 *  3. {@link likePatternOf} / {@link ftsPhraseOf} — user text to a *parameter*. Pasted raw
 *     into `MATCH`, measured 2026-11-16 against SQLite 3.53.4, `AND`, `*`, `-x`, `(` and a
 *     bare `a"b` all throw FTS5 syntax errors; pasted raw into `LIKE`, `%` and `_` match
 *     everything and nothing respectively.
 *  4. {@link snippetOf} — the extract a row shows, bounded and tag-free.
 */

/** The shortest query the trigram index can answer. */
export const FTS_MIN_LENGTH = 3

/** How many characters of body a snippet may carry, before the ellipses. */
const SNIPPET_LENGTH = 120

/** Where inside a match the window is centred: enough context to recognise the mail. */
const SNIPPET_LEAD = 24

/** Which SQL shape answers a query. */
export type SearchMode = 'fts' | 'like'

/** Whitespace collapsed and trimmed; `''` means "no query at all". */
export function normaliseQuery(raw: string | undefined | null): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * The path a normalised query takes.
 *
 * `Array.from` (code points) rather than `.length` (UTF-16 units): the difference only
 * shows up for astral characters, which is exactly the case where a wrong answer is
 * invisible.
 */
export function searchModeOf(query: string): SearchMode {
  return Array.from(query).length >= FTS_MIN_LENGTH ? 'fts' : 'like'
}

/**
 * The `LIKE` pattern for a normalised query.
 *
 * Escapes the three characters that would otherwise be syntax — `%`, `_` and the escape
 * character itself — and the caller passes `ESCAPE '\'` with it. Without this, searching
 * for `50%` returns the entire archive, which looks like a broken search rather than a
 * wildcard.
 */
export function likePatternOf(query: string): string {
  const escaped = query.replace(/[\\%_]/g, (char) => `\\${char}`)
  return `%${escaped}%`
}

/**
 * The `MATCH` phrase for a normalised query.
 *
 * A double-quoted FTS5 phrase, with embedded quotes doubled per FTS5's own escape rule. A
 * phrase rather than bare terms because that is what makes `发票 已开` mean "these words,
 * near each other" instead of "`发票` AND `已开`" — and because everything inside a phrase
 * is inert, so `AND` and `*` stop being operators.
 *
 * **The phrase still has to be produced by us, not by the user.** FTS5 phrases are
 * matched by the tokenizer, so a `-` inside the phrase is a literal, not a negation; that
 * is the property being relied on.
 */
export function ftsPhraseOf(query: string): string {
  return `"${query.replace(/"/g, '""')}"`
}

/** Runs of tag-shaped text, removed before a snippet is cut. */
const TAG_SHAPED = /<\/?[a-zA-Z][^<>]*>|<!--[\s\S]*?-->/g

/**
 * The extract a list row shows.
 *
 * Deliberately not "the first N characters of the body": the whole point of showing it
 * next to a search result is to prove *why* the mail matched, which means the match has to
 * be inside the window.
 *
 * The order of operations is the interesting part:
 *
 *  1. **Strip tag-shaped runs first.** `search_text` is tag-free by B-03, but a snippet
 *     built from `html_body` (or from a body whose sender wrote markup into their own text
 *     part) would otherwise put `<div style=…>` in a list row. Stripping before cutting also
 *     means the window is measured in visible characters.
 *  2. **Cut by code point, not by index.** Slicing a surrogate pair in half produces a
 *     replacement character inside a word, and an astral character is one character wide but
 *     two units long.
 *  3. **Fall back to the subject, then to the start of the body.** A subject-only match would
 *     otherwise render an empty snippet, which reads as a broken row; a body that does not
 *     contain the term at all proves nothing, so it shows its opening instead of a lie.
 */
export function snippetOf(
  parts: { subject: string; searchText: string },
  query: string,
): string {
  const body = compact(parts.searchText)
  const subject = compact(parts.subject)

  // The match is what makes the row a *result*, so the window follows it — and the body
  // wins over the subject, because the body is the part the row is summarising.
  const inBody = query.length === 0 ? -1 : body.indexOf(query)
  if (inBody !== -1) return clamp(body, inBody, query.length)

  const inSubject = query.length === 0 ? -1 : subject.indexOf(query)
  if (inSubject !== -1) return clamp(subject, inSubject, query.length)

  // Neither contains it: the row is here for a folder or address filter. Show the opening
  // of the body rather than an empty string, which would read as a broken row.
  return head(body)
}

/** Tag-shaped runs removed, whitespace collapsed. */
function compact(raw: string): string {
  return raw.replace(TAG_SHAPED, ' ').replace(/\s+/g, ' ').trim()
}

/** The first {@link SNIPPET_LENGTH} code points, marked as cut when something follows. */
function head(text: string): string {
  const characters = Array.from(text)
  if (characters.length <= SNIPPET_LENGTH) return text
  return `${characters.slice(0, SNIPPET_LENGTH).join('')}…`
}

/**
 * A window around one match, measured in code points, with ellipses on cut edges.
 *
 * `indexOf` gives UTF-16 offsets, so the prefix is converted to code points before the
 * window is taken — otherwise the lead varies with how many astral characters happen to
 * precede the match.
 */
function clamp(text: string, matchStart: number, matchLength: number): string {
  const characters = Array.from(text)
  // Convert the UTF-16 offset into a code-point offset.
  const start = Array.from(text.slice(0, matchStart)).length
  const length = Array.from(text.slice(matchStart, matchStart + matchLength)).length

  const windowStart = Math.max(0, start - SNIPPET_LEAD)
  const windowEnd = Math.min(characters.length, windowStart + SNIPPET_LENGTH)
  const head = characters.slice(windowStart, windowEnd).join('')

  const prefix = windowStart > 0 ? '…' : ''
  const suffix = windowEnd < characters.length ? '…' : ''
  return `${prefix}${head}${suffix}`
}
