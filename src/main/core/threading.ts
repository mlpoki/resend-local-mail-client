/**
 * Which conversation a mail belongs to (B-04, `docs/v1-scope.md` §6.1).
 *
 * The rule is a fixed ladder, and its **order** is the behaviour:
 *
 *   references (逆序) → in_reply_to → 自身 message_id → resend_email_id
 *
 * Reverse order matters. `References` is the whole ancestry oldest-first, so a
 * forward scan would file a deep reply under some distant ancestor instead of the
 * mail it answers; the last known entry is the closest parent. Whichever rung hits,
 * the parent's `thread_id` is inherited — never a recomputed chain, because thread
 * ids are resolved once at ingest and a reply must not depend on how deep it is.
 *
 * **Nothing here is retroactive.** §6.1 says a late original "不回填、不重算，允许会话
 * 分叉". This module only ever *decides* a thread for one mail and has no way to move an
 * existing row; whether a row's stored thread may be replaced is `mail.repo`'s decision,
 * and it keeps the stored value for anything already archived.
 *
 * The lookup is injected rather than a database handle, which keeps the ladder pure
 * and lets the tests record exactly which ids were consulted — that is how "stops at
 * the first hit" is observable without reaching inside.
 */

/** The header/identity input one mail offers to the ladder. */
export interface ThreadingInput {
  /** `References` in the sender's order: oldest first. */
  references: readonly string[]
  /** `In-Reply-To`, already stripped of angle brackets. */
  inReplyTo: string | null
  /** This mail's own `Message-ID`, already stripped of angle brackets. */
  messageId: string | null
  /** The provider's id, used only when the mail has no `Message-ID` at all. */
  resendEmailId: string
}

/** Which rung decided. Recorded so the reason a mail has a thread is answerable. */
export type ThreadRule = 'references' | 'in-reply-to' | 'message-id' | 'resend-email-id'

export interface ThreadResolution {
  threadId: string
  rule: ThreadRule
  /** The id that was inherited from, or `null` for the two "start a thread" rungs. */
  parentMessageId: string | null
}

/** Answers "what thread does this local `message_id` belong to?", or `null`. */
export type ThreadLookup = (messageId: string) => string | null

/**
 * Strips the angle brackets a `Message-ID` is conventionally wrapped in.
 *
 * The archive stores ids bare (see `mail.repo`), because a comparison between
 * `References` and `message_id` must not depend on a sender having formatted both
 * the same way. Returns `null` for a value that is empty once trimmed, so an
 * absent header and a header holding only whitespace behave identically.
 */
export function bareMessageId(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim().replace(/^<(.*)>$/s, '$1').trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Splits a `References` (or `In-Reply-To`) header into bare ids, oldest first.
 *
 * The bracketed form is what senders write and what a folded header looks like
 * once unfolded; the unbracketed fallback exists because the value is compared
 * against a stored column and a malformed header should still be usable rather
 * than thread the mail under nothing.
 */
export function parseMessageIdList(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined) return []
  const bracketed = raw.match(/<[^<>]*>/g)
  const source = bracketed ?? [raw]
  const ids: string[] = []
  for (const candidate of source) {
    // An unbracketed value may hold several whitespace-separated ids.
    for (const token of candidate.split(/\s+/)) {
      const id = bareMessageId(token)
      if (id !== null) ids.push(id)
    }
  }
  return ids
}

/**
 * Reads one header case-insensitively.
 *
 * V-003 §2 measured that every key the account returned was lower-case, but the type
 * is `Record<string, string>` and nothing guarantees that forever (the same reason
 * `mail.repo` had to read `message-id` this way).
 */
export function headerValue(headers: Record<string, string> | null, name: string): string | null {
  if (headers === null) return null
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return null
}

export interface ThreadingHeaderSource {
  headers: Record<string, string> | null
  /** The list row's `message_id`, already bare or bracketed. */
  messageId: string
  resendEmailId: string
}

/**
 * Turns a detail's headers into the ladder's input.
 *
 * The **header wins over the list field**. V-001 §2 measured them equal, but the
 * header is the record of what the sender wrote and it is what a reply's
 * `References` will name; preferring the list copy would mean threading on a value
 * the sender never used.
 */
export function threadingInputFromHeaders(source: ThreadingHeaderSource): ThreadingInput {
  const messageId =
    bareMessageId(headerValue(source.headers, 'message-id')) ?? bareMessageId(source.messageId)

  return {
    references: parseMessageIdList(headerValue(source.headers, 'references')),
    inReplyTo: bareMessageId(headerValue(source.headers, 'in-reply-to')),
    messageId,
    resendEmailId: source.resendEmailId,
  }
}

/**
 * Applies the ladder.
 *
 * Every rung is tried in order and the first success wins. The two "start a thread"
 * rungs deliberately reuse a stable value rather than inventing one: `thread_id` is
 * the local identity of a conversation, and a random id would make a mail's thread
 * change if its row were ever rebuilt.
 *
 * The two single-id rungs are re-normalised here even though the documented input is
 * already bare. A blank or bracketed value reaching this function would otherwise
 * become a `thread_id` of `'   '` or `'<x@y>'` — a thread that matches nothing and
 * cannot be repaired afterwards, because the row is settled on insert.
 */
export function resolveThread(input: ThreadingInput, lookup: ThreadLookup): ThreadResolution {
  for (let index = input.references.length - 1; index >= 0; index -= 1) {
    const candidate = bareMessageId(input.references[index])
    if (candidate === null) continue
    const threadId = lookup(candidate)
    if (threadId !== null) {
      return { threadId, rule: 'references', parentMessageId: candidate }
    }
  }

  const inReplyTo = bareMessageId(input.inReplyTo)
  if (inReplyTo !== null) {
    const threadId = lookup(inReplyTo)
    if (threadId !== null) {
      return { threadId, rule: 'in-reply-to', parentMessageId: inReplyTo }
    }
  }

  const messageId = bareMessageId(input.messageId)
  if (messageId !== null) {
    return { threadId: messageId, rule: 'message-id', parentMessageId: null }
  }

  return { threadId: input.resendEmailId, rule: 'resend-email-id', parentMessageId: null }
}
