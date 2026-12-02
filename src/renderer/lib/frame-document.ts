import { hasSafeLinkScheme } from './link-scheme'

/**
 * B-10, second half: the document that goes into the sandbox frame.
 *
 * ## What this module is for
 *
 * The frame needs a *script* — it measures its own height and reports it, and it intercepts
 * link clicks (ADR-0002). But the frame is also the place where a mail's HTML is rendered, so
 * "there is a script in here" must not mean "the mail managed to run something". The two are
 * kept apart by **nonce**: the bootstrap below is the only script the frame's CSP will execute,
 * because the nonce is fresh per render and appears only in markup this module builds.
 *
 * ## The measurement that shaped it
 *
 * A `srcdoc` frame **inherits the parent document's CSP**, and inherited policies are
 * *intersected* with the frame's own. Measured 2026-11-17 in the real app shell: with the app's
 * `script-src 'self'`, a nonce-authorized script inside the frame did not run — the parent's
 * policy had no `nonce-` source, so the frame's script had nothing to match. Adding the
 * bootstrap's **sha256** to the *parent's* policy made it run again.
 *
 * So a nonce alone is not enough, and this module therefore exposes two documents rather than
 * one:
 *
 *  - {@link frameDocument} — what goes in `srcdoc`: the frame's own strict CSP, plus the
 *    bootstrap with this render's nonce.
 *  - {@link BOOTSTRAP_HASH} — the sha256 of that bootstrap's exact source, which the parent's
 *    CSP must allow for the same script to survive the intersection.
 *
 * The hash is a constant because the bootstrap's text is a constant: it interpolates nothing.
 * That is deliberate — a script whose bytes depend on the mail could not be allowlisted, and
 * computing a hash per render would only move the problem.
 */

/**
 * The fixed bootstrap that runs inside the frame.
 *
 * Three jobs, and each one is a rule from ADR-0002:
 *
 *  1. **Report the height.** `postMessage` with the document's height, on load and whenever the
 *     content resizes (an image finishing, a font swapping in, a body that reflows on window
 *     resize). `ResizeObserver` rather than a polling loop, and coalesced through
 *     `requestAnimationFrame` so a resize storm does not become a message storm.
 *  2. **Intercept link clicks.** A body's link must not navigate the frame, and it must not open
 *     anything on its own; ADR-0002 makes the parent confirm first. `preventDefault` happens on
 *     *every* click through the capture phase, because a link inside a nested element would
 *     otherwise never reach a listener on `document`.
 *  3. **Nothing else.** No DOM mutation of mail content, no fetch, no storage, no `eval`. The
 *     frame's origin is opaque, so any of those would fail anyway; not writing them means a
 *     later maintainer cannot adopt one by accident.
 *
 * Written in ES5 with no template literals and no arrow functions so that:
 *  - the hash below is stable against a reformat by a newer transpiler target, and
 *  - the script is readable in the frame's inspector exactly as it appears in this file.
 *
 * ## Why the first measurement is deferred
 *
 * Measured 2026-11-17 in this app's `srcdoc` frame, reading `document.documentElement.scrollHeight`
 * at different points after the document began loading:
 *
 * | read at                              | height |
 * | ------------------------------------ | ------ |
 * | document parse                       | **0**  |
 * | `load`                               | **0**  |
 * | `load` + 100 ms                      | **0**  |
 * | first `requestAnimationFrame`        | 141    |
 * | second `requestAnimationFrame`       | 150    |
 *
 * In a `srcdoc` frame the layout box appears a frame later than `load`, so a synchronous read in
 * the `load` handler reports `0` — and `0` collapses the reading pane, which is the exact failure
 * this ticket exists to prevent. Both `requestAnimationFrame` and `ResizeObserver` observe the
 * post-layout value, and `ResizeObserver` is used for the initial report as well as every later
 * resize because it fires once on observe.
 *
 * **Do not "simplify" this to a synchronous call** — it looks equivalent and produces a pane that
 * silently sizes to nothing. `tests/renderer/mail-body-frame.e2e.mjs` asserts a non-zero height
 * precisely so that a regression here fails a test rather than a reading session.
 */
const BOOTSTRAP_SOURCE = [
  '(function () {',
  '  function measure() {',
  '    var html = document.documentElement;',
  '    var body = document.body;',
  '    var height = Math.max(',
  '      html ? html.scrollHeight : 0,',
  '      body ? body.scrollHeight : 0',
  '    );',
  '    parent.postMessage({ type: "mail-height", height: height }, "*");',
  '  }',
  '  function measureNextFrame() {',
  '    if (typeof requestAnimationFrame === "function") {',
  '      requestAnimationFrame(function () { requestAnimationFrame(measure); });',
  '    } else {',
  '      setTimeout(measure, 16);',
  '    }',
  '  }',
  '  function onReady() {',
  '    measureNextFrame();',
  '    if (typeof ResizeObserver === "function") {',
  '      var queued = false;',
  '      new ResizeObserver(function () {',
  '        if (queued) { return; }',
  '        queued = true;',
  '        requestAnimationFrame(function () {',
  '          queued = false;',
  '          measure();',
  '        });',
  '      }).observe(document.documentElement);',
  '    } else {',
  '      window.addEventListener("resize", measureNextFrame);',
  '    }',
  '  }',
  '  if (document.readyState === "complete") { onReady(); }',
  '  else { window.addEventListener("load", onReady); }',
  '  document.addEventListener("click", function (event) {',
  '    var node = event.target;',
  '    var link = node && node.closest ? node.closest("a[href]") : null;',
  '    if (!link) { return; }',
  '    event.preventDefault();',
  '    event.stopPropagation();',
  '    parent.postMessage({ type: "mail-link", href: link.getAttribute("href") }, "*");',
  '  }, true);',
  '  parent.postMessage({ type: "mail-frame-ready" }, "*");',
  '})();',
].join('\n')

export { BOOTSTRAP_SOURCE }

/**
 * The script's sha256, in the CSP's `sha256-<base64>` form.
 *
 * Must match {@link BOOTSTRAP_SOURCE} byte for byte. `tests/renderer/frame-document.test.ts`
 * recomputes it from the source, because a hash that drifts from its script fails *silently*:
 * the frame simply stops reporting its height and the mail pane collapses.
 */
export const BOOTSTRAP_HASH = 'sha256-2tNFNXNsO/POviu9vs/e1HKf7lAh8yc2Bz9+CI++pAc='

/** The frame's own policy, exactly as `docs/v1-scope.md` §7.4 fixes it. */
export function frameContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    'img-src data: https: http:',
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
  ].join('; ')
}

/**
 * A nonce for one render.
 *
 * `crypto.getRandomValues` rather than `Math.random`: the value is the only thing standing
 * between a mail's own `<script>` and execution, and a predictable nonce would be a guessable
 * one. 18 bytes → 24 base64 characters, well past what guessing needs to be infeasible.
 *
 * Injectable for the same reason every clock in this repo is: a test that had to accept "some
 * random string" could not assert that the nonce in the CSP is the nonce on the script.
 */
export interface NonceOptions {
  /** `crypto` from the caller, so the frame document is testable outside a browser. */
  crypto?: Pick<Crypto, 'getRandomValues'> | undefined
}

export function createNonce(options: NonceOptions = {}): string {
  const source = options.crypto ?? globalThis.crypto
  const bytes = new Uint8Array(18)
  source.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The CSS the frame starts from, before the mail's own inline styles are applied. */
const FRAME_BASE_STYLE = [
  'html,body{margin:0;padding:0;}',
  // The body must not scroll on its own: the parent sizes the frame to the measured height, so a
  // nested scrollbar would be a second scroll region inside the first.
  'body{',
  'overflow:hidden;',
  'font-family:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;',
  'font-size:14px;',
  'line-height:1.55;',
  'color:#1d2330;',
  'word-break:break-word;',
  '}',
  /**
   * Flattens positioning inside the body.
   *
   * **What this does and does not stop.** A body's `position:fixed` cannot cover the *main
   * interface* at all — the frame is its own box, and nothing inside it can paint outside that
   * box. That is the property the ticket's overlay sample actually depends on, and it comes from
   * the iframe element, not from this line.
   *
   * This line covers the weaker case: an overlay covering the *mail's own* content inside the
   * frame. It is a normal author rule with `!important`, so a mail that writes
   * `style="position:fixed !important"` **beats it** — inline `!important` outranks a stylesheet's
   * `!important`. Measured 2026-11-18. It is here because it defeats the honest-accident version
   * (a newsletter with a sticky header) cheaply; it is not a sandbox and must not be read as one.
   */
  'body *{position:static !important;}',
  'img{max-width:100%;height:auto;}',
  'table{max-width:100%;}',
  'a{color:#2b5bb8;}',
  // A `pre` or a long URL must wrap rather than introduce horizontal scroll.
  'pre{white-space:pre-wrap;}',
].join('')

/**
 * Builds the complete `srcdoc` for one mail body.
 *
 * Order in `<head>` matters: the CSP meta is first so nothing before it can be interpreted, and
 * the bootstrap is in the body so the document is parseable when it runs.
 *
 * The bootstrap is injected with the nonce; the CSP allows *only* that nonce. A `<script>` the
 * mail itself contains was already removed by `sanitizeMailHtml`, and if one somehow survived it
 * would run without the nonce and be refused — which is the point of doing both.
 */
export function frameDocument(input: { html: string; nonce: string }): string {
  const policy = frameContentSecurityPolicy(input.nonce)
  return [
    '<!doctype html>',
    '<html><head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    `<style>${FRAME_BASE_STYLE}</style>`,
    '</head><body>',
    input.html,
    `<script nonce="${input.nonce}">${BOOTSTRAP_SOURCE}</script>`,
    '</body></html>',
  ].join('')
}

/**
 * What the bootstrap posts back. Anything else is ignored by {@link parseFrameMessage}.
 *
 * `mail-frame-ready` is not decoration. It is the only signal that the frame's **script** ran, and
 * "the script ran" is exactly what failed silently during development: when the parent CSP was
 * missing the bootstrap's hash, the frame rendered the mail perfectly and reported no height, so
 * the pane collapsed with nothing in any console the app reads. A `mail-height` that is simply
 * small is ambiguous — a short body looks identical to a dead script — whereas `frame-ready` plus
 * "no height ever arrived" names the failure outright.
 */
export type FrameMessage =
  | { type: 'mail-height'; height: number }
  | { type: 'mail-link'; href: string }
  | { type: 'mail-frame-ready' }

/**
 * Validates one `message` event's payload.
 *
 * **This does not check the source.** `event.source === frame.contentWindow` is the caller's
 * job, and it is the check that matters: an opaque origin reports `origin === "null"`, so
 * verifying the origin would accept a message from *any* sandboxed frame on the page — that is,
 * from the mail being rendered, which is exactly the attacker. The source check is unforgeable;
 * this function only decides whether the payload is one we know.
 *
 * A `height` is clamped to a positive finite integer. `Infinity`, `NaN`, `-5` and `1e9` are all
 * strings a hostile or merely broken frame could send, and passing any of them to a CSS height
 * would either collapse the pane or push the rest of the page off-screen.
 */
export const MAX_FRAME_HEIGHT = 30_000

export function parseFrameMessage(data: unknown): FrameMessage | null {
  if (data === null || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const type = record['type']

  if (type === 'mail-frame-ready') return { type }

  if (type === 'mail-height') {
    const raw = record['height']
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
    const height = Math.max(0, Math.min(MAX_FRAME_HEIGHT, Math.round(raw)))
    return { type, height }
  }

  if (type === 'mail-link') {
    const href = record['href']
    if (typeof href !== 'string' || href.trim().length === 0) return null
    return { type, href }
  }

  return null
}

/**
 * Whether a link from a body may be handed to the system browser at all.
 *
 * Confirmation is not enough on its own: a user clicking "打开" on a `file://` or `javascript:`
 * link has been asked, but what they were asked to approve is not something the app should do.
 *
 * This is the *second* decision about the same URL — `sanitize.ts` already kept or dropped the
 * `href` while the body was being prepared. Both read their allowlist from
 * `lib/link-scheme.ts` so the two cannot drift; this function exists because "renderable inside
 * the frame" and "the OS may be asked to open it" are different questions, and only the second
 * one leaves the app.
 */
export function isOpenableLink(href: string): boolean {
  return hasSafeLinkScheme(href)
}
