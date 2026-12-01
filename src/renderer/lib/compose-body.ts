import DOMPurify from 'dompurify'
import { hasSafeLinkScheme } from './link-scheme'

const ALLOWED_TAGS = [
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'u',
  'blockquote',
  'ul',
  'ol',
  'li',
  'pre',
  'code',
  'hr',
  'a',
]

export interface SerializedComposeBody {
  html: string
  text: string
}

function cleanSafeLinks(root: ParentNode): void {
  for (const anchor of Array.from(root.querySelectorAll('a[href]'))) {
    const href = anchor.getAttribute('href') ?? ''
    if (!hasSafeLinkScheme(href)) {
      anchor.removeAttribute('href')
    }
  }
}

function inlineText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? ''
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'br') return '\n'
  if (tag === 'hr') return '---'
  if (tag === 'a') {
    const label = Array.from(el.childNodes).map(inlineText).join('')
    const href = el.getAttribute('href')?.trim() ?? ''
    if (href.length === 0) return label
    const trimmedLabel = label.trim()
    if (trimmedLabel.length > 0 && trimmedLabel !== href && `mailto:${trimmedLabel}` !== href) {
      return `${label} (${href})`
    }
    return trimmedLabel.length > 0 ? label : href
  }
  return Array.from(el.childNodes).map(inlineText).join('')
}

function renderList(el: HTMLElement, ordered: boolean): string {
  const items = Array.from(el.children)
    .filter((child) => child.tagName.toLowerCase() === 'li')
    .map((li, index) => {
      const prefix = ordered ? `${index + 1}. ` : '- '
      const content = blockChildrenToText(li).trim()
      if (content.length === 0) return ''
      const lines = content.split('\n')
      return lines
        .map((line, lineIndex) => (lineIndex === 0 ? `${prefix}${line}` : `  ${line}`))
        .join('\n')
    })
    .filter((entry) => entry.length > 0)
  return items.join('\n')
}

function blockChildrenToText(parent: ParentNode): string {
  const blocks: string[] = []
  let inlineBuffer = ''

  const flushInline = (): void => {
    const trimmed = inlineBuffer.replace(/^\n+|\n+$/g, '')
    if (trimmed.length > 0) blocks.push(trimmed)
    inlineBuffer = ''
  }

  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      inlineBuffer += child.textContent ?? ''
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const el = child as HTMLElement
    const tag = el.tagName.toLowerCase()

    if (tag === 'p' || /^h[1-6]$/.test(tag)) {
      flushInline()
      const text = blockChildrenToText(el).trim()
      if (text.length > 0) blocks.push(text)
      continue
    }

    if (tag === 'blockquote') {
      flushInline()
      const inner = blockChildrenToText(el).trim()
      if (inner.length > 0) {
        const quoted = inner
          .split('\n')
          .map((line) => (line.length > 0 ? `> ${line}` : '> '))
          .join('\n')
        blocks.push(quoted)
      }
      continue
    }

    if (tag === 'ul' || tag === 'ol') {
      flushInline()
      const rendered = renderList(el, tag === 'ol')
      if (rendered.length > 0) blocks.push(rendered)
      continue
    }

    if (tag === 'pre') {
      flushInline()
      const code = (el.textContent ?? '').replace(/^\n+|\n+$/g, '')
      if (code.length > 0) blocks.push(code)
      continue
    }

    if (tag === 'hr') {
      flushInline()
      blocks.push('---')
      continue
    }

    inlineBuffer += inlineText(el)
  }

  flushInline()
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function serializeComposeBody(rawHtml: string): SerializedComposeBody {
  if (rawHtml.trim().length === 0) {
    return { html: '', text: '' }
  }

  const purified = DOMPurify.sanitize(rawHtml, {
    WHOLE_DOCUMENT: false,
    RETURN_DOM: true,
    ALLOWED_TAGS,
    ALLOWED_ATTR: ['href'],
    ALLOW_DATA_ATTR: false,
  }) as unknown as HTMLElement

  cleanSafeLinks(purified)

  const text = blockChildrenToText(purified)
  if (text.length === 0) {
    return { html: '', text: '' }
  }

  return {
    html: purified.innerHTML,
    text,
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function plainTextToHtml(text: string): string {
  const normalized = text.replaceAll('\r\n', '\n').trim()
  if (normalized.length === 0) return ''
  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll('\n', '<br>')}</p>`)
    .join('')
}
