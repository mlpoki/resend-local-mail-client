import { describe, expect, it } from 'vitest'
import {
  htmlToText,
  normaliseRecipients,
  searchTextOf,
  splitAddress,
} from '../../src/main/core/mime'

/**
 * B-03: the two normalisations that happen on the way into the archive.
 *
 * `docs/v1-scope.md` §6.2 fixes the first: `search_text` is the plain text body,
 * or the HTML with its tags stripped. The second is §6.1's promise that a
 * recipient address is stored lower-cased while the original is still shown —
 * `email_recipients.address` is the key `address.list` groups on, so a mixed-case
 * row would split one address into two entries.
 *
 * The HTML cases include `<style>` and `<script>` because they are the ones a
 * naive `replace(/<[^>]+>/g, '')` gets wrong: it leaves CSS and JS in the search
 * index, so searching for a selector or a variable name finds unrelated mail.
 */

describe('mime · htmlToText', () => {
  it('drops tags and keeps their text', () => {
    expect(htmlToText('<p>第一段</p><p>第二段</p>')).toBe('第一段 第二段')
  })

  it('removes script and style contents, not just their tags', () => {
    const html = `
      <style>.invoice { color: red }</style>
      <script>var total = 42</script>
      <p>发票已开具</p>
    `
    const text = htmlToText(html)

    expect(text).toContain('发票已开具')
    expect(text).not.toContain('color: red')
    expect(text).not.toContain('var total')
  })

  it('decodes the entities that would otherwise pollute the index', () => {
    const text = htmlToText('<p>A &amp; B &lt;tag&gt; &quot;quoted&quot;</p>')

    expect(text).toBe('A & B <tag> "quoted"')
  })

  it('collapses whitespace so a wrapped sentence matches a contiguous query', () => {
    // Source HTML is wrapped arbitrarily; a search for a phrase must not depend
    // on where the sender's formatter put a newline.
    expect(htmlToText('<p>please   find\n the invoice</p>')).toBe('please find the invoice')
  })

  it('has no tag fragments left in its output', () => {
    const text = htmlToText('<div><b>bold</b><br/>text</div>')
    expect(text).not.toMatch(/[<>]/)
  })
})

describe('mime · searchTextOf', () => {
  it('prefers the plain text body when there is one', () => {
    expect(searchTextOf({ text: 'plain version', html: '<p>html version</p>' })).toBe(
      'plain version',
    )
  })

  it('falls back to tag-stripped HTML when there is no text body', () => {
    expect(searchTextOf({ text: null, html: '<p>html only</p>' })).toBe('html only')
  })

  it('treats a whitespace-only text body as absent', () => {
    // A `text/plain` part that is only a newline carries no searchable content;
    // preferring it over a real HTML body would make the mail unfindable.
    expect(searchTextOf({ text: '   \n\t ', html: '<p>real content</p>' })).toBe('real content')
  })

  it('answers an empty string when there is no body at all', () => {
    expect(searchTextOf({ text: null, html: null })).toBe('')
  })

  it('keeps non-ASCII subject text searchable through the body, not the subject', () => {
    // `search_text` is the body column; the subject has its own indexed column.
    expect(searchTextOf({ text: '您的发票已就绪', html: null })).toBe('您的发票已就绪')
  })
})

describe('mime · splitAddress', () => {
  it('parses a bare address', () => {
    expect(splitAddress('someone@example.test')).toEqual({
      address: 'someone@example.test',
      displayName: null,
    })
  })

  it('parses a display name form and keeps the original casing of the name', () => {
    // Measured 2026-11-06 (V-001 §2): every real sample was a bare address, so
    // the display-name branch is the one that must not assume it never happens.
    expect(splitAddress('Ada Lovelace <Ada@Example.Test>')).toEqual({
      address: 'ada@example.test',
      displayName: 'Ada Lovelace',
    })
  })

  it('strips the quotes Resend puts around a name containing a comma', () => {
    expect(splitAddress('"Doe, Jane" <jane@example.test>').displayName).toBe('Doe, Jane')
  })

  it('lower-cases the address but never the display name', () => {
    const parsed = splitAddress('MiXeD Name <MiXeD@Example.TEST>')
    expect(parsed.address).toBe('mixed@example.test')
    expect(parsed.displayName).toBe('MiXeD Name')
  })

  it('answers an empty original rather than crashing when the input is empty', () => {
    expect(splitAddress('')).toEqual({ address: '', displayName: null })
  })
})

describe('mime · normaliseRecipients', () => {
  const lower = (values: string[]): string[] => values.map((value) => value.toLowerCase())

  it('lower-cases every kind and keeps only the address', () => {
    const recipients = normaliseRecipients({
      to: ['A@Example.Test'],
      cc: ['B@Example.Test'],
      bcc: ['C@Example.Test'],
    })

    expect(recipients).toEqual([
      { address: 'a@example.test', kind: 'to' },
      { address: 'b@example.test', kind: 'cc' },
      { address: 'c@example.test', kind: 'bcc' },
    ])
  })

  it('emits one entry per distinct (address, kind) pair, not per duplicate', () => {
    // `email_recipients` is keyed on (email_id, address, kind), so a duplicate
    // would fail the insert and take the whole mail down with it.
    const recipients = normaliseRecipients({
      to: ['a@example.test', 'A@Example.test'],
      cc: [],
      bcc: [],
    })

    expect(recipients).toEqual([{ address: 'a@example.test', kind: 'to' }])
  })

  it('keeps the same address under two kinds, because that is two facts', () => {
    const recipients = normaliseRecipients({
      to: ['a@example.test'],
      cc: ['a@example.test'],
      bcc: [],
    })

    expect(recipients.map((entry) => entry.kind)).toEqual(['to', 'cc'])
  })

  it('prefers received_for over to when it is present', () => {
    // V-001 §2: `received_for` is the catch-all landing address; `to` can be a
    // header the sender chose. Grouping by `to` would split one channel across
    // whatever the sender happened to write.
    const recipients = normaliseRecipients({
      to: ['header@example.test'],
      cc: [],
      bcc: [],
      receivedFor: ['Bounce@Example.Test'],
    })

    expect(recipients).toEqual([{ address: 'bounce@example.test', kind: 'to' }])
  })

  it('ignores empty and whitespace-only entries', () => {
    expect(normaliseRecipients({ to: ['', '  ', 'a@example.test'], cc: [], bcc: [] })).toEqual([
      { address: 'a@example.test', kind: 'to' },
    ])
  })

  it('agrees with splitAddress on the address it stores', () => {
    const parsed = splitAddress('Some Body <Mixed@Example.Test>')
    expect(lower([parsed.address])).toEqual(['mixed@example.test'])
    expect(normaliseRecipients({ to: [parsed.address], cc: [], bcc: [] })).toEqual([
      { address: 'mixed@example.test', kind: 'to' },
    ])
  })
})

/**
 * Regression: a malformed numeric entity must not throw.
 *
 * Mail bodies are attacker-controlled. `String.fromCodePoint` raises `RangeError` for a
 * code point outside the Unicode range, and that exception used to escape
 * `saveInbound` — so one crafted entity (`&#x110000;`) failed that mail on *every*
 * pass, and the watermark kept re-fetching it forever.
 */
describe('mime · malformed entities do not throw', () => {
  const hostile = ['&#x110000;', '&#999999999999;', '&#xFFFFFFFF;', '&#xD800;', '&#-1;']

  it.each(hostile)('leaves %s as literal text instead of throwing', (entity) => {
    expect(() => htmlToText(`<p>${entity}</p>`)).not.toThrow()
    expect(htmlToText(`<p>${entity}</p>`)).toBe(entity)
  })

  it('still decodes valid entities around a malformed one', () => {
    // The guard must not disable decoding wholesale.
    expect(htmlToText('<p>A &amp; &#x110000; B</p>')).toBe('A & &#x110000; B')
  })

  it('decodes a valid astral code point', () => {
    expect(htmlToText('<p>&#x1F600;</p>')).toBe('😀')
  })
})
