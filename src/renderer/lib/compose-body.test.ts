// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { plainTextToHtml, serializeComposeBody } from './compose-body'

describe('serializeComposeBody', () => {
  it('returns empty html and text for empty Tiptap paragraphs', () => {
    expect(serializeComposeBody('')).toEqual({ html: '', text: '' })
    expect(serializeComposeBody('<p></p>')).toEqual({ html: '', text: '' })
    expect(serializeComposeBody('<p><br></p>')).toEqual({ html: '', text: '' })
  })

  it('keeps email-safe subset tags and strips unsafe attributes, styles, and scripts', () => {
    const dirty =
      '<h2 class="x" style="color:red" onclick="alert(1)">Title</h2>' +
      '<p data-foo="bar">Hello <strong>world</strong> and <em>italic</em></p>' +
      '<script>alert(1)</script>' +
      '<img src="https://evil.test/px.png" />'

    const result = serializeComposeBody(dirty)
    expect(result.html).toBe('<h2>Title</h2><p>Hello <strong>world</strong> and <em>italic</em></p>')
    expect(result.text).toBe('Title\n\nHello world and italic')
  })

  it('keeps safe links and removes unsafe href schemes while preserving anchor text', () => {
    const raw =
      '<p><a href="https://example.com/docs" target="_blank">Docs</a> ' +
      '<a href="javascript:alert(1)">Bad</a> ' +
      '<a href="mailto:hi@example.com">hi@example.com</a></p>'

    const result = serializeComposeBody(raw)
    expect(result.html).toBe(
      '<p><a href="https://example.com/docs">Docs</a> <a>Bad</a> <a href="mailto:hi@example.com">hi@example.com</a></p>',
    )
    expect(result.text).toBe('Docs (https://example.com/docs) Bad hi@example.com')
  })

  it('derives structured plain text for lists, blockquotes, code blocks, and hr', () => {
    const raw =
      '<blockquote><p>Quoted line 1</p><p>Quoted line 2</p></blockquote>' +
      '<ul><li>Alpha</li><li>Beta</li></ul>' +
      '<ol><li>First</li><li>Second</li></ol>' +
      '<pre><code>const x = 1;\nconst y = 2;</code></pre>' +
      '<hr />'

    const result = serializeComposeBody(raw)
    expect(result.text).toBe(
      '> Quoted line 1\n> \n> Quoted line 2\n\n- Alpha\n- Beta\n\n1. First\n2. Second\n\nconst x = 1;\nconst y = 2;\n\n---',
    )
  })
})

describe('plainTextToHtml', () => {
  it('escapes HTML entities and wraps paragraphs safely', () => {
    expect(plainTextToHtml('')).toBe('')
    expect(plainTextToHtml('Hello <world> &\nline 2\n\nPara 2')).toBe(
      '<p>Hello &lt;world&gt; &amp;<br>line 2</p><p>Para 2</p>',
    )
  })
})
