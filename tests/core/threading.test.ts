import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import {
  parseMessageIdList,
  resolveThread,
  threadingInputFromHeaders,
} from '../../src/main/core/threading'
import type { InboundDetail } from '../../src/main/resend/provider'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-04: which conversation a mail belongs to (`docs/v1-scope.md` §6.1).
 *
 * The ladder is fixed by the design doc and its *order* is the whole behaviour:
 *
 *   references (逆序) → in_reply_to → 自身 message_id → resend_email_id
 *
 * Two things here are easy to get subtly wrong and are therefore pinned:
 *
 *  1. **Reverse, and stop at the first hit.** A reply's `References` lists the whole
 *     ancestry oldest-first, so scanning forwards would file a deep reply under the
 *     root's parent instead of its own parent.
 *  2. **Nothing is retroactive.** A reply that lands before its original keeps the
 *     thread it got; when the original shows up later the older row must not move
 *     (the design doc allows the fork outright, and rethreading a visible row would
 *     make conversations jump under the user).
 *
 * V-003 measured that the three headers are available and that key casing is not
 * guaranteed forever, so the header reading is exercised case-insensitively.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-07T12:00:00.000Z')

// ------------------------------------------------------------------ pure ladder

/** A lookup that records what it was asked, so "stops at the first hit" is visible. */
function lookupFrom(known: Record<string, string>): {
  asked: string[]
  lookup: (messageId: string) => string | null
} {
  const asked: string[] = []
  return {
    asked,
    lookup: (messageId) => {
      asked.push(messageId)
      return known[messageId] ?? null
    },
  }
}

describe('threading · the ladder', () => {
  it('takes the thread of the last Reference the archive knows', () => {
    // Grandparent → parent → reply. The archive knows both ancestors, so the
    // parent (last in the list) is the one that decides.
    const { lookup, asked } = lookupFrom({
      'grandparent@example.test': 'thread-grandparent',
      'parent@example.test': 'thread-parent',
    })

    const resolution = resolveThread(
      {
        references: ['grandparent@example.test', 'parent@example.test'],
        inReplyTo: null,
        messageId: 'reply@example.test',
        resendEmailId: 're-reply',
      },
      lookup,
    )

    expect(resolution.threadId).toBe('thread-parent')
    expect(resolution.rule).toBe('references')
    expect(resolution.parentMessageId).toBe('parent@example.test')
    // Reverse scan: the parent is asked first and the answer ends the search.
    expect(asked).toEqual(['parent@example.test'])
  })

  it('keeps walking backwards when the newest references are unknown', () => {
    // The archive has the root but not the middle mail: the root still wins over
    // falling through to `in-reply-to`, because References is checked first.
    const { lookup, asked } = lookupFrom({ 'root@example.test': 'thread-root' })

    const resolution = resolveThread(
      {
        references: ['root@example.test', 'missing@example.test'],
        inReplyTo: 'also-missing@example.test',
        messageId: 'reply@example.test',
        resendEmailId: 're-reply',
      },
      lookup,
    )

    expect(resolution.threadId).toBe('thread-root')
    expect(resolution.rule).toBe('references')
    expect(asked).toEqual(['missing@example.test', 'root@example.test'])
  })

  it('falls through to in-reply-to when no Reference is known', () => {
    const { lookup, asked } = lookupFrom({ 'direct-parent@example.test': 'thread-direct' })

    const resolution = resolveThread(
      {
        references: ['unknown@example.test'],
        inReplyTo: 'direct-parent@example.test',
        messageId: 'reply@example.test',
        resendEmailId: 're-reply',
      },
      lookup,
    )

    expect(resolution.threadId).toBe('thread-direct')
    expect(resolution.rule).toBe('in-reply-to')
    // Both References were tried before the fallback was consulted.
    expect(asked).toEqual(['unknown@example.test', 'direct-parent@example.test'])
  })

  it('starts a thread under its own message id when nothing is known', () => {
    const { lookup } = lookupFrom({})

    const resolution = resolveThread(
      { references: [], inReplyTo: null, messageId: 'fresh@example.test', resendEmailId: 're-fresh' },
      lookup,
    )

    expect(resolution.threadId).toBe('fresh@example.test')
    expect(resolution.rule).toBe('message-id')
    expect(resolution.parentMessageId).toBeNull()
  })

  it('falls back to the Resend id when the mail has no Message-ID at all', () => {
    // V-003 §3's degenerate rule, and the only path that can reach it: the archive
    // has to give the row *some* thread, and an empty one would make every later
    // thread query ambiguous.
    const { lookup } = lookupFrom({})

    const resolution = resolveThread(
      { references: [], inReplyTo: null, messageId: null, resendEmailId: 're-anonymous' },
      lookup,
    )

    expect(resolution.threadId).toBe('re-anonymous')
    expect(resolution.rule).toBe('resend-email-id')
  })

  it('ignores an empty message id rather than threading on the empty string', () => {
    const { lookup } = lookupFrom({ '': 'thread-nothing' })

    const resolution = resolveThread(
      { references: [], inReplyTo: null, messageId: '   ', resendEmailId: 're-1' },
      lookup,
    )

    expect(resolution.threadId).toBe('re-1')
    expect(resolution.rule).toBe('resend-email-id')
  })
})

// -------------------------------------------------------------- header reading

describe('threading · reading the headers', () => {
  it('splits a folded References header into bare ids', () => {
    // A real header arrives folded across lines with a leading space; the ids are
    // the bracketed tokens and the whitespace between them is not part of any id.
    const raw = '\r\n <one@example.test>\r\n <two@example.test>'

    expect(parseMessageIdList(raw)).toEqual(['one@example.test', 'two@example.test'])
  })

  it('accepts an unbracketed References value', () => {
    // Not what a compliant sender writes, but the column comparison is what makes
    // threading work, so a value without brackets still has to yield usable ids.
    expect(parseMessageIdList('one@example.test two@example.test')).toEqual([
      'one@example.test',
      'two@example.test',
    ])
  })

  it('returns no ids for a missing or blank header', () => {
    expect(parseMessageIdList(null)).toEqual([])
    expect(parseMessageIdList('   ')).toEqual([])
    expect(parseMessageIdList(null)).toEqual([])
  })

  it('reads message-id, in-reply-to and references regardless of header casing', () => {
    // V-003 §2 measured lower-case keys, but the type is `Record<string, string>`,
    // so matching on the exact spelling would break the day Resend changes it.
    const input = threadingInputFromHeaders({
      headers: {
        'Message-ID': '<self@example.test>',
        'In-Reply-To': '<parent@example.test>',
        'References': '<root@example.test> <parent@example.test>',
      },
      messageId: '',
      resendEmailId: 're-1',
    })

    expect(input.messageId).toBe('self@example.test')
    expect(input.inReplyTo).toBe('parent@example.test')
    expect(input.references).toEqual(['root@example.test', 'parent@example.test'])
  })

  it('prefers the detail header over the list field when both exist', () => {
    // The list's `message_id` is present (V-001 §2) but the header is the record of
    // what the sender actually wrote; threading compares against the header.
    const input = threadingInputFromHeaders({
      headers: { 'message-id': '<from-header@example.test>' },
      messageId: '<from-list@example.test>',
      resendEmailId: 're-1',
    })

    expect(input.messageId).toBe('from-header@example.test')
  })

  it('uses the list message id when the detail carries no headers', () => {
    const input = threadingInputFromHeaders({
      headers: null,
      messageId: '<from-list@example.test>',
      resendEmailId: 're-1',
    })

    expect(input.messageId).toBe('from-list@example.test')
  })
})

// ------------------------------------------------------- the archive's behaviour

function detail(overrides: Partial<InboundDetail> = {}): InboundDetail {
  return {
    resendEmailId: 're-1',
    messageId: '<self@example.test>',
    from: 'sender@example.test',
    to: ['a@inbox.example.test'],
    cc: [],
    bcc: [],
    subject: 'Subject',
    createdAt: '2026-11-07T11:00:00.000Z',
    html: '<p>body</p>',
    text: 'body',
    headers: null,
    receivedFor: ['a@inbox.example.test'],
    attachments: [],
    attachmentCount: 0,
    rawDownload: null,
    ...overrides,
  }
}

function repository(database: MailDatabase) {
  let counter = 0
  return createMailRepository({
    database,
    now: NOW,
    newId: () => {
      counter += 1
      return `local-${String(counter)}`
    },
  })
}

function threadOf(database: MailDatabase, resendEmailId: string): string {
  const row = database
    .prepare('SELECT thread_id FROM received_emails WHERE resend_email_id = ?')
    .get(resendEmailId) as { thread_id: string } | undefined
  if (row === undefined) throw new Error(`no row for ${resendEmailId}`)
  return row.thread_id
}

describe('threading · the archive', () => {
  it('files a reply under the thread of the mail it answers', () => {
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({
        resendEmailId: 're-root',
        messageId: '<root@example.test>',
        headers: { 'message-id': '<root@example.test>' },
      }),
    )
    repo.saveInbound(
      detail({
        resendEmailId: 're-reply',
        messageId: '<reply@example.test>',
        headers: {
          'message-id': '<reply@example.test>',
          'in-reply-to': '<root@example.test>',
          references: '<root@example.test>',
        },
      }),
    )

    expect(threadOf(database, 're-root')).toBe('root@example.test')
    // The reply shares the root's thread id, which is what makes one conversation
    // one row in the thread query.
    expect(threadOf(database, 're-reply')).toBe('root@example.test')
  })

  it('does not move an older row when the original arrives afterwards', () => {
    // The acceptance line "迟到回复不回溯". The reply lands first and becomes its own
    // thread head; the original arrives later and gets its own thread too. The
    // design doc allows this fork rather than rethreading a row the user may
    // already be looking at.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({
        resendEmailId: 're-reply',
        messageId: '<reply@example.test>',
        headers: {
          'message-id': '<reply@example.test>',
          'in-reply-to': '<root@example.test>',
        },
      }),
    )
    expect(threadOf(database, 're-reply')).toBe('reply@example.test')

    repo.saveInbound(
      detail({
        resendEmailId: 're-root',
        messageId: '<root@example.test>',
        headers: { 'message-id': '<root@example.test>' },
      }),
    )

    // The late original did not reach back into the reply.
    expect(threadOf(database, 're-reply')).toBe('reply@example.test')
    expect(threadOf(database, 're-root')).toBe('root@example.test')
  })

  it('does not rethread a settled mail when it is synced again', () => {
    // The same non-retroactivity, reached the other way: a mail that was archived
    // as its own thread head is re-fetched after its parent appears. Recomputing
    // the ladder on update would silently move the conversation.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    const reply = detail({
      resendEmailId: 're-reply',
      messageId: '<reply@example.test>',
      headers: {
        'message-id': '<reply@example.test>',
        'in-reply-to': '<root@example.test>',
      },
    })
    repo.saveInbound(reply)
    expect(threadOf(database, 're-reply')).toBe('reply@example.test')

    repo.saveInbound(
      detail({
        resendEmailId: 're-root',
        messageId: '<root@example.test>',
        headers: { 'message-id': '<root@example.test>' },
      }),
    )
    repo.saveInbound(reply)

    expect(threadOf(database, 're-reply')).toBe('reply@example.test')
  })

  it('settles a failed placeholder on the thread it belongs to when its body arrives', () => {
    // A row written while the detail call failed has no headers, so it can only
    // carry its own message id. Repairing it is the one transition where the
    // thread may settle: the placeholder was never a decision, and leaving it
    // would split the conversation in two.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({
        resendEmailId: 're-root',
        messageId: '<root@example.test>',
        headers: { 'message-id': '<root@example.test>' },
      }),
    )
    repo.saveFailedInbound({
      resendEmailId: 're-reply',
      messageId: '<reply@example.test>',
      from: 'sender@example.test',
      to: ['a@inbox.example.test'],
      cc: [],
      bcc: [],
      subject: 'Re: Subject',
      createdAt: '2026-11-07T11:30:00.000Z',
      attachmentCount: 0,
    })
    expect(threadOf(database, 're-reply')).toBe('reply@example.test')

    repo.saveInbound(
      detail({
        resendEmailId: 're-reply',
        messageId: '<reply@example.test>',
        headers: {
          'message-id': '<reply@example.test>',
          'in-reply-to': '<root@example.test>',
        },
      }),
    )

    expect(threadOf(database, 're-reply')).toBe('root@example.test')
  })

  it('gives every unrelated mail its own thread', () => {
    // The negative control for the ladder: without this, a lookup that always
    // answered would still pass every reply test above.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({ resendEmailId: 're-a', messageId: '<a@example.test>', headers: { 'message-id': '<a@example.test>' } }),
    )
    repo.saveInbound(
      detail({ resendEmailId: 're-b', messageId: '<b@example.test>', headers: { 'message-id': '<b@example.test>' } }),
    )

    expect(threadOf(database, 're-a')).toBe('a@example.test')
    expect(threadOf(database, 're-b')).toBe('b@example.test')
  })

  it('does not loop when a sender lists its own Message-ID in References', () => {
    // A malformed sender can name its own id in `References` (or a relay rewrites the
    // header that way). There is no explicit self-edge guard and none is needed: a new
    // row is not in the table yet, so the lookup answers nothing and the mail simply
    // starts its own thread. Pinned because "resolution consults the archive" is
    // exactly the kind of step that could later be reordered into finding itself.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({
        resendEmailId: 're-self',
        messageId: '<self@example.test>',
        headers: {
          'message-id': '<self@example.test>',
          references: '<self@example.test>',
          'in-reply-to': '<self@example.test>',
        },
      }),
    )

    expect(threadOf(database, 're-self')).toBe('self@example.test')
  })

  it('follows the nearest known ancestor, not the root', () => {
    // A three-deep chain: root → middle → leaf. The leaf must join the *middle's*
    // thread, and since the middle inherited the root's id, that is the root's id.
    // The point is that no new thread id is invented at any depth.
    const database = freshDatabase('mail-thread-')
    const repo = repository(database)

    repo.saveInbound(
      detail({
        resendEmailId: 're-root',
        messageId: '<root@example.test>',
        headers: { 'message-id': '<root@example.test>' },
      }),
    )
    repo.saveInbound(
      detail({
        resendEmailId: 're-middle',
        messageId: '<middle@example.test>',
        headers: {
          'message-id': '<middle@example.test>',
          'in-reply-to': '<root@example.test>',
          references: '<root@example.test>',
        },
      }),
    )
    repo.saveInbound(
      detail({
        resendEmailId: 're-leaf',
        messageId: '<leaf@example.test>',
        headers: {
          'message-id': '<leaf@example.test>',
          'in-reply-to': '<middle@example.test>',
          references: '<root@example.test> <middle@example.test>',
        },
      }),
    )

    expect(threadOf(database, 're-middle')).toBe('root@example.test')
    expect(threadOf(database, 're-leaf')).toBe('root@example.test')
  })
})
