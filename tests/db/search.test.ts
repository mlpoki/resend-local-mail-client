import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from './temporary-database'
import {
  FTS_MIN_LENGTH,
  ftsPhraseOf,
  likePatternOf,
  normaliseQuery,
  searchModeOf,
  snippetOf,
} from '../../src/main/db/search'
import { listMail } from '../../src/main/db/mail.query'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-08: search picks its own tool from the query's length, and both tools find the mail.
 *
 * The length rule is not a performance nicety — it is forced by the tokenizer. The
 * `trigram` index keys three-character sequences, so a two-character query has nothing
 * to match against no matter how it is phrased. 「发票」 is exactly that case, and it is
 * the one §9 names, so the `< 3` branch is the one that must not be an afterthought.
 *
 * Three properties are load-bearing here and each is tested against a way the naive
 * version lies:
 *
 *  1. **The mode is chosen by code point, not by UTF-16 unit.** A one-character query of
 *     an astral character is two `.length` units, and routing it to FTS would make it
 *     silently unfindable.
 *  2. **User text is never pasted into `MATCH` raw.** Measured 2026-11-16 against
 *     SQLite 3.53.4: `AND`, `*`, `-x`, `(`, and a bare `a"b` all throw FTS5 syntax
 *     errors, and a thrown query is a search box that breaks on apostrophes.
 *  3. **The snippet never carries markup.** `search_text` is tag-free by B-03, but the
 *     list is where a naive `html_body` reads would leak `<div style=…>` into a row, so
 *     the extractor strips tag-shaped runs itself rather than trusting its caller.
 */
afterEach(cleanupDatabases)

function insertMail(
  database: MailDatabase,
  values: {
    id: string
    subject: string
    searchText?: string
    html?: string | null
    receivedAt?: string
  },
): void {
  const stamp = values.receivedAt ?? new Date('2026-11-16T12:00:00.000Z').toISOString()
  database
    .prepare(
      `INSERT INTO received_emails
         (id, resend_email_id, thread_id, from_address, subject, search_text, html_body,
          received_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      values.id,
      `resend-${values.id}`,
      `thread-${values.id}`,
      'sender@example.test',
      values.subject,
      values.searchText ?? '',
      values.html ?? null,
      stamp,
      stamp,
    )
  database
    .prepare("INSERT INTO email_recipients (email_id, address, kind) VALUES (?, 'a@inbox.test', 'to')")
    .run(values.id)
}

describe('search mode selection', () => {
  it('sends a two-character query down the LIKE path', () => {
    // §9's own example. The trigram index cannot answer this, so the fallback is what
    // makes the acceptance criterion reachable at all.
    expect(searchModeOf('发票')).toBe('like')
    expect(searchModeOf('发票a')).toBe('fts')
  })

  it('counts code points, not UTF-16 units', () => {
    // `𐌰` is one character but `.length === 2`; treating it as two would route a
    // one-character search to FTS, where it can never match.
    expect('𐌰'.length).toBe(2)
    expect(searchModeOf('𐌰')).toBe('like')
    expect(searchModeOf('ab')).toBe('like')
    expect(searchModeOf('abc')).toBe('fts')
    expect(FTS_MIN_LENGTH).toBe(3)
  })

  it('collapses whitespace so a double space still matches a contiguous phrase', () => {
    // The FTS branch builds a phrase; `发票  已开` with two spaces would be a phrase with
    // an empty component and match nothing, which reads as "no such mail".
    expect(normaliseQuery('  发票   已开  ')).toBe('发票 已开')
  })
})

describe('query translation', () => {
  it('treats LIKE wildcards in the user text as literal characters', () => {
    // Without escaping, `%` matches everything and `_` matches any one character, so a
    // search for `50%` would return the whole archive.
    expect(likePatternOf('50%')).toBe('%50\\%%')
    expect(likePatternOf('a_b')).toBe('%a\\_b%')
    expect(likePatternOf('a\\b')).toBe('%a\\\\b%')
  })

  it('quotes user text into a phrase so FTS operators are inert', () => {
    // Every one of these throws when pasted raw into MATCH (measured 2026-11-16).
    expect(ftsPhraseOf('AND')).toBe('"AND"')
    expect(ftsPhraseOf('*')).toBe('"*"')
    expect(ftsPhraseOf('a"b')).toBe('"a""b"')
    expect(ftsPhraseOf('NEAR(a b)')).toBe('"NEAR(a b)"')
  })
})

describe('search finds mail through the list channel', () => {
  it('finds a 2-character term through the LIKE path', async () => {
    const database = freshDatabase('search-like-')
    insertMail(database, { id: 'm1', subject: '本月发票', searchText: '请查收附件里的发票' })
    insertMail(database, { id: 'm2', subject: '报销流程', searchText: '流程说明见附件' })

    const page = listMail(database, { folder: 'inbox', query: '发票' })

    expect(page.rows.map((row) => row.id)).toEqual(['m1'])
    expect(page.total).toBe(1)
  })

  it('finds a 3-character term through the FTS path', async () => {
    const database = freshDatabase('search-fts-')
    insertMail(database, { id: 'm1', subject: 'Monthly invoice', searchText: 'please find the invoice attached' })
    insertMail(database, { id: 'm2', subject: 'Welcome', searchText: 'nothing to see' })

    // `invo` is a trigram-sized substring, which `unicode61` would not match: that is the
    // whole reason the index is built with the trigram tokenizer.
    const page = listMail(database, { folder: 'inbox', query: 'invo' })

    expect(page.rows.map((row) => row.id)).toEqual(['m1'])
  })

  it('matches a term anywhere, not only at a token boundary', async () => {
    const database = freshDatabase('search-substring-')
    insertMail(database, { id: 'm1', subject: 'Quarterly', searchText: 'the invoicing runs monthly' })

    expect((listMail(database, { folder: 'inbox', query: 'invoic' })).rows.map((row) => row.id)).toEqual(['m1'])
    expect((listMail(database, { folder: 'inbox', query: 'voic' })).rows.map((row) => row.id)).toEqual(['m1'])
  })

  it('survives every query that would break raw FTS syntax', () => {
    const database = freshDatabase('search-hostile-')
    insertMail(database, { id: 'm1', subject: 'hello', searchText: 'hello world' })

    for (const query of ['AND', '*', '-x', '(', 'a"b', 'OR', 'NEAR(a b)', '"', 'a AND b']) {
      // The assertion is "does not throw", not "returns a row": what is under test is that a
      // user cannot type a search that breaks the query.
      expect(() => listMail(database, { folder: 'inbox', query })).not.toThrow()
    }
  })

  it('treats wildcard characters as literals end to end', async () => {
    const database = freshDatabase('search-wildcard-')
    insertMail(database, { id: 'm1', subject: 'discount', searchText: 'save 50% today' })
    insertMail(database, { id: 'm2', subject: 'plain', searchText: 'nothing special' })

    const page = listMail(database, { folder: 'inbox', query: '50%' })

    expect(page.rows.map((row) => row.id)).toEqual(['m1'])
  })

  it('does not search when the query is only whitespace', async () => {
    const database = freshDatabase('search-blank-')
    insertMail(database, { id: 'm1', subject: 'one', searchText: 'one' })
    insertMail(database, { id: 'm2', subject: 'two', searchText: 'two' })

    const page = listMail(database, { folder: 'inbox', query: '   ' })

    // A blank search box must mean "everything", not "nothing": the latter looks like an
    // empty archive.
    expect(page.rows).toHaveLength(2)
  })
})

describe('which index answered', () => {
  /**
   * The two tests below make the FTS index and the content table *disagree*, which is the
   * only way to observe which path answered through the public interface.
   *
   * `drop the FTS trigger, then write` leaves a row whose tokens are absent from the index;
   * `write, then drop the trigger, then update` leaves stale tokens in it. A search that
   * finds the row anyway proves it went to the content table; one that finds it through the
   * stale tokens proves it went to the index. Neither assertion can pass by accident, which
   * is what the earlier "finds the mail" tests cannot say on their own: both paths return
   * the row, so they only pin the *result*, not the routing the ticket specifies.
   */
  it('answers a 3-character query from email_fts', async () => {
    const database = freshDatabase('search-path-fts-')
    insertMail(database, { id: 'm1', subject: 'invoice', searchText: 'attached invoice' })
    // The index still holds `invoice`; the body no longer does.
    database.exec('DROP TRIGGER received_emails_au')
    database.prepare("UPDATE received_emails SET subject = 'other', search_text = 'other' WHERE id = 'm1'").run()

    const page = listMail(database, { folder: 'inbox', query: 'invoic' })

    // `subject` and `search_text` in the content table say `other`; only the index knows.
    expect(page.rows.map((row) => row.id)).toEqual(['m1'])
  })

  it('answers a 2-character query from the content table', async () => {
    const database = freshDatabase('search-path-like-')
    // Inserted with the AI trigger gone, so the index never saw this mail at all.
    database.exec('DROP TRIGGER received_emails_ai')
    insertMail(database, { id: 'm1', subject: '发票', searchText: '请查收发票' })

    expect((listMail(database, { folder: 'inbox', query: '发票' })).rows.map((row) => row.id)).toEqual(['m1'])
    // The same mail is invisible to a 3-character search, because that path reads the index
    // and the index has no row for it. This is the negative half: without it, the assertion
    // above would also pass under a single LIKE-everything implementation.
    expect((listMail(database, { folder: 'inbox', query: '请查收' })).rows).toEqual([])
  })
})

describe('snippets', () => {
  it('never carries markup, even when the source text has tags in it', () => {
    const snippet = snippetOf(
      { subject: 'Weekly digest', searchText: 'before <div style="color:red">发票</div> after' },
      '发票',
    )

    expect(snippet).not.toContain('<')
    expect(snippet).not.toContain('>')
    expect(snippet).not.toContain('color:red')
    expect(snippet).toContain('发票')
  })

  it('centres the window on the match and marks both cut edges', () => {
    const searchText = `${'前缀'.repeat(80)}发票${'后缀'.repeat(80)}`
    const snippet = snippetOf({ subject: 's', searchText }, '发票')

    expect(snippet).toContain('发票')
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    // Bounded, so one enormous body cannot become a list row.
    expect(Array.from(snippet).length).toBeLessThanOrEqual(140)
  })

  it('falls back to the subject when the term only matched there', () => {
    // A subject-only hit would otherwise render an empty snippet, which reads as a
    // broken row rather than as a match.
    const snippet = snippetOf({ subject: '发票已开具', searchText: 'unrelated body' }, '发票')

    expect(snippet).toContain('发票')
    expect(snippet).not.toContain('unrelated')
  })

  it('shows the beginning of the body when nothing contains the term', () => {
    const snippet = snippetOf({ subject: 's', searchText: 'plain body text' }, 'absent')

    expect(snippet).toBe('plain body text')
  })

  it('keeps astral characters whole', () => {
    // Slicing by UTF-16 unit would cut a surrogate pair in half and produce a replacement
    // character in the middle of a word.
    const snippet = snippetOf({ subject: 's', searchText: `𐌰${'𐌰'.repeat(200)}` }, '𐌰')

    expect(snippet).not.toContain('\ufffd')
    expect([...snippet].every((ch) => ch !== '\ufffd')).toBe(true)
  })

  it('shows the opening of a huge body, not a window around a deep match', () => {
    // The deliberate trade recorded in `snippetOf`: the body is cut before it is examined, so a
    // match past the scan limit cannot be centred on. Measured 2026-11-17, centring on it cost
    // 65 ms per 50-row page at 100 KB bodies and 640 ms at 1 MB — the list would visibly hang.
    const deep = `${'前缀'.repeat(5_000)}发票`
    const snippet = snippetOf({ subject: 's', searchText: deep }, '发票')

    // It is still a correct hit (the query found it) showing the opening of the mail.
    expect(snippet).not.toContain('发票')
    expect(snippet.startsWith('前缀')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
  })

  it('costs a bounded amount per row regardless of body size', () => {
    // The rule the fix exists for, asserted as a ratio rather than an absolute time so it does
    // not depend on the machine: a huge body must not cost proportionally more.
    const small = '发票'.repeat(10)
    const huge = '发票'.repeat(500_000)

    const measure = (text: string): number => {
      const started = performance.now()
      for (let run = 0; run < 50; run += 1) snippetOf({ subject: 's', searchText: text }, '发票')
      return performance.now() - started
    }

    // Warm up, then compare.
    measure(small)
    measure(huge)
    const smallCost = Math.max(measure(small), 0.5)
    const hugeCost = measure(huge)

    // Generous bound: the point is "not proportional", and a tight one would flake on a busy
    // machine. It still fails loudly if the truncation is removed — the untruncated version is
    // thousands of times more work on the 50,000× longer body.
    expect(hugeCost / smallCost).toBeLessThan(50)
  })
})
