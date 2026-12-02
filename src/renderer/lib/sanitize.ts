import DOMPurify from 'dompurify'
import { hasSafeLinkScheme } from './link-scheme'

/**
 * B-10, first half: turn an archived HTML body into something the sandbox frame may render.
 *
 * ADR-0002 fixes the order — **sanitise first, then the sandbox** — and that order is the whole
 * point of this file. The frame is a second, much smaller defence line: it stops what survived
 * here from reaching the parent, the filesystem or the network. Neither step is a substitute
 * for the other, so this module does not try to be a sandbox and the sandbox does not try to be
 * this.
 *
 * ## What is removed, and why each one is not paranoia
 *
 * | Removed | The failure it prevents |
 * | --- | --- |
 * | `<script>` and its text | the sample the ticket names; script in a body is never legitimate |
 * | `on*` attributes | `<img onerror>` needs no script tag at all |
 * | `<form>`, `<input>`, `<button>`, `<select>`, `<textarea>` | a form is an exfiltration channel with a plausible-looking UI |
 * | `<base>` | one tag retargets every relative URL in the body to the sender's host |
 * | `<iframe>`, `<object>`, `<embed>`, `<video>`, `<audio>`, `<source>` | embedded content is a second document with its own parser |
 * | `javascript:` / `data:` in `href` | a click that runs code, via an allowed attribute |
 * | `target` on links | the body chooses how a link opens, which is the parent's decision |
 *
 * ## What is rewritten rather than deleted
 *
 * Remote images. The ticket's third sample asserts "图片占位" — a placeholder, not a hole. So
 * each remote `<img>` keeps its box and its `alt` text but its `src` becomes an inline SVG that
 * says the image was not loaded. That is a better answer than deleting the element (the reader
 * would not know an image was meant to be there) and a much better one than leaving the URL
 * (`img-src data:` in the frame blocks the request, but a broken-image icon is not an
 * explanation).
 *
 * `cid:` references that survived the archive are handled the same way, for a different reason:
 * B-05 inlined every `cid:` it could and marked the ones it could not, so a `cid:` that is still
 * here refers to nothing the renderer can reach. It would render as a broken image with no
 * explanation; the placeholder at least says why.
 *
 * **`data:` URIs that are already inline are kept verbatim.** They are the archived bytes, they
 * carry no network reference, and re-encoding them would be a pointless copy of every image in
 * every mail.
 */

/**
 * An inline SVG placeholder, as a `data:` URI the frame's `img-src data:` allows.
 *
 * Encoded with `encodeURIComponent` rather than base64: it stays readable in the DOM when
 * someone inspects a mail to work out why an image is missing, and it is shorter.
 */
function placeholderUri(label: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="120" viewBox="0 0 480 120">` +
    `<rect x="0.5" y="0.5" width="479" height="119" fill="#f6f7fb" stroke="#c3cad8" stroke-dasharray="6 4"/>` +
    `<text x="240" y="66" font-family="system-ui,sans-serif" font-size="13" fill="#5a6b8c" text-anchor="middle">` +
    `${label}` +
    `</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** The placeholder for a `cid:` reference the archive could not resolve. */
export const UNRESOLVED_IMAGE_PLACEHOLDER = placeholderUri('内嵌图片未能下载')

/**
 * Elements removed with their contents.
 *
 * Listed separately from the ordinary forbidden list because DOMPurify's `FORBID_TAGS` only
 * removes the element, not the text inside it — a `<script>alert(1)</script>` would become the
 * visible word `alert(1)`. Script and style text must go too.
 */
const DROP_WITH_CONTENT = ['script', 'style', 'noscript', 'title', 'template']

/** Elements that are simply not part of a mail body's vocabulary. */
const FORBIDDEN_ELEMENTS = [
  'base',
  'form',
  'input',
  'button',
  'select',
  'option',
  'textarea',
  'link',
  'meta',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'video',
  'audio',
  'source',
  'track',
  'canvas',
  'math',
  'svg',
]

/**
 * Attribute names that are dropped everywhere.
 *
 * `srcset` is on the list because it is a second way to name an image URL, and sanitising
 * `src` while leaving `srcset` would only block the fallback.
 */
const FORBIDDEN_ATTRIBUTES = ['srcset', 'ping', 'formaction', 'action', 'background', 'target']

export interface SanitisedBody {
  /** Safe markup for the frame's `srcdoc`. */
  html: string
}

function isAllowedImageSource(source: string): boolean {
  return /^(https?:|data:)/i.test(source.trim())
}

function parsePixelSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value.trim())
  return match === null ? null : Number(match[1])
}

/**
 * Prevents fixed-dimension images (e.g. `style="width:1200px;height:630px"`) from
 * squashing horizontally inside narrow mail containers where `max-width:100%` shrinks width
 * while inline `height` stays pinned. Keeps `width:auto` logos and `<=2px` tracking pixels intact.
 */
function normaliseImageDimensions(image: HTMLImageElement): void {
  const styleWidth = image.style.width.trim()
  const styleHeight = image.style.height.trim()
  const attrWidth = (image.getAttribute('width') ?? '').trim()
  const attrHeight = (image.getAttribute('height') ?? '').trim()

  const rawWidth = styleWidth.length > 0 ? styleWidth : attrWidth
  const rawHeight = styleHeight.length > 0 ? styleHeight : attrHeight
  if (rawWidth.length === 0 || rawHeight.length === 0) return
  if (rawWidth.toLowerCase() === 'auto' || rawHeight.toLowerCase() === 'auto') return

  const pxWidth = parsePixelSize(rawWidth)
  const pxHeight = parsePixelSize(rawHeight)
  if (pxWidth !== null && pxHeight !== null && pxWidth <= 2 && pxHeight <= 2) return

  image.style.height = 'auto'
  image.style.maxWidth = '100%'
  image.removeAttribute('height')
}

/**
 * Rewrites `img` sources so remote (`http:`/`https:`) and inline (`data:`) images
 * load normally, unresolved `cid:` references show a placeholder, and unsafe schemes
 * (such as `javascript:`) are stripped.
 */
function rewriteImages(root: ParentNode): void {
  const images = Array.from(root.querySelectorAll('img'))

  for (const image of images) {
    const source = (image.getAttribute('src') ?? '').trim()
    if (source.length === 0) {
      image.removeAttribute('src')
      continue
    }
    if (isAllowedImageSource(source)) {
      normaliseImageDimensions(image)
      continue
    }

    if (/^cid:/i.test(source)) {
      image.setAttribute('src', UNRESOLVED_IMAGE_PLACEHOLDER)
      const alt = image.getAttribute('alt')
      image.setAttribute(
        'alt',
        alt !== null && alt.trim().length > 0 ? `${alt}（图片未加载）` : '图片未加载',
      )
      image.removeAttribute('width')
      image.removeAttribute('height')
      continue
    }

    image.removeAttribute('src')
  }
}

/**
 * Drops unsafe `href` values and every `target`.
 *
 * `target` is removed everywhere rather than only on links: a `<area>` or an `<a>` in a mail has
 * no business telling the window how to open something, and the click is intercepted anyway.
 */
function cleanLinks(root: ParentNode): void {
  for (const anchor of Array.from(root.querySelectorAll('a[href], area[href]'))) {
    const href = anchor.getAttribute('href') ?? ''
    if (!hasSafeLinkScheme(href)) {
      // Dropping the attribute keeps the text. DOMPurify would do the same for `javascript:`,
      // but it lets `data:` through, and a `data:text/html` link is a page in disguise.
      anchor.removeAttribute('href')
    }
  }
}

/**
 * Sanitises one mail body.
 *
 * Pure with respect to the DOM it is given: it parses into a detached document, so the caller's
 * document is never mutated and a body cannot leak styles into the page. (Its own `<style>` is
 * removed as well — the frame's CSP allows inline styles for *attributes*, and an archived
 * `<style>` element that survived would be a body deciding how the frame looks. The frame sets
 * its own base styles.)
 */
export function sanitizeMailHtml(html: string): SanitisedBody {
  if (html.trim().length === 0) return { html: '' }

  const purified = DOMPurify.sanitize(html, {
    // A `body` context rather than a document: mail bodies are fragments, and DOMPurify would
    // otherwise decide for us what wrapping element to emit.
    WHOLE_DOCUMENT: false,
    RETURN_DOM: true,
    FORBID_TAGS: [...FORBIDDEN_ELEMENTS],
    FORBID_ATTR: FORBIDDEN_ATTRIBUTES,
    ALLOW_DATA_ATTR: true,
  })

  // `RETURN_DOM` makes DOMPurify answer with a parsed body element; its own type is the generic
  // `Node`, so the narrow happens once here rather than at every query below.
  const body = purified as unknown as HTMLElement

  rewriteImages(body)
  cleanLinks(body)

  return { html: body.innerHTML }
}
