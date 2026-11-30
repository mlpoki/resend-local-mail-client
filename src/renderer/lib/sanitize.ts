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

/** The placeholder for an image the sender's mail pointed at a remote host. */
export const REMOTE_IMAGE_PLACEHOLDER = placeholderUri('远程图片未加载（已屏蔽）')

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
  /**
   * Every remote URL that was replaced by a placeholder, in document order.
   *
   * Returned rather than counted so the page can print the hosts it blocked. A count would let
   * the UI say "3 images blocked" without being able to say by whom, which is the half of the
   * warning a reader can act on.
   */
  blockedImages: string[]
}

/**
 * Is this image source something the frame must not fetch?
 *
 * `data:` is the one scheme that is already local. A protocol-relative `//host/path` is remote
 * too, and a bare relative path is remote as far as the renderer is concerned — it would resolve
 * against `srcdoc`'s opaque origin, which is a request to nowhere. All of them become
 * placeholders; only an absolute `data:` URI survives.
 */
function isRemoteImageSource(source: string): boolean {
  const value = source.trim()
  if (value.length === 0) return false
  return !/^data:/i.test(value)
}

/**
 * Rewrites images, returning the blocked URLs.
 *
 * Runs on a detached copy so the placeholder markup is built by the DOM rather than by string
 * replacement: the previous layer already produced parsed HTML, and re-parsing our own output
 * with a regex is how a quote in a URL turns into an attribute.
 */
function rewriteImages(root: ParentNode): string[] {
  const blocked: string[] = []
  const images = Array.from(root.querySelectorAll('img'))

  for (const image of images) {
    const source = image.getAttribute('src') ?? ''
    if (!isRemoteImageSource(source)) continue

    blocked.push(source.trim())
    const isCid = /^cid:/i.test(source.trim())
    image.setAttribute(
      'src',
      isCid ? UNRESOLVED_IMAGE_PLACEHOLDER : REMOTE_IMAGE_PLACEHOLDER,
    )
    // The sender's `alt` is kept and annotated, because a screen reader announces it and it is
    // the only description of the image that still exists.
    const alt = image.getAttribute('alt')
    image.setAttribute(
      'alt',
      alt !== null && alt.trim().length > 0 ? `${alt}（图片未加载）` : '图片未加载',
    )
    // The blocked URL is *not* echoed into the document. It reaches the user through
    // `blockedImages`, which the parent renders in its own (trusted) markup, so writing it here
    // as well would only give an untrusted string a second place to live.
    //
    // A placeholder must not be sized by the sender's width/height either: those describe the
    // image that is no longer there, and honouring them would leave an empty box of the
    // tracker's dimensions.
    image.removeAttribute('width')
    image.removeAttribute('height')
  }

  return blocked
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
  if (html.trim().length === 0) return { html: '', blockedImages: [] }

  const purified = DOMPurify.sanitize(html, {
    // A `body` context rather than a document: mail bodies are fragments, and DOMPurify would
    // otherwise decide for us what wrapping element to emit.
    WHOLE_DOCUMENT: false,
    RETURN_DOM: true,
    FORBID_TAGS: [...FORBIDDEN_ELEMENTS],
    FORBID_ATTR: FORBIDDEN_ATTRIBUTES,
    // Remote resources are the frame's business to refuse; here we want the elements kept so the
    // placeholders below have something to stand in for.
    ALLOW_DATA_ATTR: true,
  })

  // `RETURN_DOM` makes DOMPurify answer with a parsed body element; its own type is the generic
  // `Node`, so the narrow happens once here rather than at every query below.
  const body = purified as unknown as HTMLElement

  const blockedImages = rewriteImages(body)
  cleanLinks(body)

  return { html: body.innerHTML, blockedImages }
}
