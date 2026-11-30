// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import MailBodyFrame from './MailBodyFrame.vue'

/**
 * The `MailBodyFrame` component's own boundary (§7.5).
 *
 * The e2e driver (`scripts/e2e-mail-detail.mjs`) proves the guard against a real mail in the real
 * app, but it needs a Resend key and 90 seconds. That left the one invariant this component exists
 * for — a height message from anything other than *this* frame is ignored — with no fast guard: a
 * regression would only be caught by the slow suite, and only on a machine with a real archive.
 *
 * **Why this is not a rendered-DOM assertion.** An opaque-origin `iframe` is not reachable from
 * jsdom, so what a *real* frame posts cannot be reproduced here. What can be pinned is the
 * decision the component makes given a `message` event — which is exactly where the bug would be.
 * The handler is driven directly, with a stand-in `contentWindow`, so the test asserts the branch
 * rather than trusting a browser to reproduce it.
 */

interface Harness {
  root: HTMLElement
  emitLink: ReturnType<typeof vi.fn>
  emitBlocked: ReturnType<typeof vi.fn>
  fakeWindow: object
  frameElement: HTMLIFrameElement | null
  destroy: () => void
}

/**
 * Mounts the component with its `frame` ref filled by a fake window.
 *
 * The component reads `frame.value?.contentWindow` on every message, so the test has to put
 * *something* there — the real element has none in jsdom. `component.vm` is not exposed by
 * `createApp` without a ref, so the element is found through the rendered DOM and its
 * `contentWindow` is defined with `Object.defineProperty` (jsdom reports it as a getter).
 */
function mount(payload: { html: string | null }): Harness {
  const root = document.createElement('div')
  document.body.appendChild(root)

  const emitLink = vi.fn()
  const emitBlocked = vi.fn()
  const fakeWindow = { marker: 'the frame that owns this document' }

  const app = createApp({
    render: () =>
      h(MailBodyFrame, {
        html: payload.html,
        onLink: emitLink,
        onBlocked: emitBlocked,
      }),
  })
  app.mount(root)

  const iframe = root.querySelector('iframe')
  if (iframe === null) throw new Error('MailBodyFrame did not render a frame')
  Object.defineProperty(iframe, 'contentWindow', { value: fakeWindow, configurable: true })

  return {
    root,
    emitLink,
    emitBlocked,
    fakeWindow,
    frameElement: iframe,
    destroy: () => {
      app.unmount()
      root.remove()
    },
  }
}

/** Posts a message as if it came from `source`. */
function post(source: unknown, data: unknown): void {
  const event = new MessageEvent('message', { data })
  Object.defineProperty(event, 'source', { value: source, configurable: true })
  window.dispatchEvent(event)
}

/** The frame's inline height, which is what the report drives. */
function frameHeight(harness: Harness): number {
  const style = harness.frameElement?.getAttribute('style') ?? ''
  const match = /height:\s*(\d+)px/u.exec(style)
  return match === null ? Number.NaN : Number(match[1])
}

let harness: Harness | null = null

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  harness?.destroy()
  harness = null
  document.body.innerHTML = ''
})

describe('the frame element', () => {
  it('renders sandbox="allow-scripts" and never allow-same-origin', () => {
    harness = mount({ html: '<p>hi</p>' })

    const sandbox = harness.frameElement?.getAttribute('sandbox')

    // §7.3. Asserted on the live attribute so a future prop or binding cannot widen it.
    expect(sandbox).toBe('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')
  })

  it('writes the mail into srcdoc with the frame CSP and a nonce', () => {
    harness = mount({ html: '<p>hello</p>' })

    const srcdoc = harness.frameElement?.getAttribute('srcdoc') ?? ''

    expect(srcdoc).toContain("default-src 'none'")
    expect(srcdoc).toContain('hello')
    expect(srcdoc).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/u)
  })

  it('never puts a script from the mail into the document', () => {
    harness = mount({ html: '<p>x</p><script>alert(1)</script>' })

    expect(harness.frameElement?.getAttribute('srcdoc') ?? '').not.toContain('alert(1)')
  })
})

describe('the height guard (§7.5)', () => {
  it('accepts a height from its own frame', async () => {
    harness = mount({ html: '<p>hi</p>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-height', height: 321 })
    await nextTick()

    expect(frameHeight(mounted)).toBe(321)
  })

  it('ignores a height from any other source, however well-formed the payload', async () => {
    // **The assertion the guard exists for.** The payload is valid; only the sender is wrong.
    // A guard that checked the shape — or `origin`, which is `"null"` for every opaque frame —
    // would accept this and a mail could resize its own pane.
    harness = mount({ html: '<p>hi</p>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-height', height: 200 })
    await nextTick()
    expect(frameHeight(mounted)).toBe(200)

    post({ someOtherWindow: true }, { type: 'mail-height', height: 3000 })
    post(window, { type: 'mail-height', height: 3000 })
    post(null, { type: 'mail-height', height: 3000 })
    await nextTick()

    expect(frameHeight(mounted)).toBe(200)
  })

  it('ignores a malformed payload even from its own frame', async () => {
    harness = mount({ html: '<p>hi</p>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-height', height: 250 })
    await nextTick()

    for (const height of [Number.NaN, Number.POSITIVE_INFINITY, '400', null, undefined]) {
      post(mounted.fakeWindow, { type: 'mail-height', height })
    }
    post(mounted.fakeWindow, { type: 'something-else', height: 9999 })
    post(mounted.fakeWindow, 'mail-height')
    await nextTick()

    expect(frameHeight(mounted)).toBe(250)
  })

  it('keeps the pane from collapsing even when the frame reports zero', async () => {
    // An empty body measures 0; a 0-height pane hides everything below it.
    harness = mount({ html: '' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-height', height: 0 })
    await nextTick()

    expect(frameHeight(mounted)).toBeGreaterThanOrEqual(80)
  })

  it('clamps an absurd height rather than pushing the page off-screen', async () => {
    harness = mount({ html: '<p>hi</p>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-height', height: 1e9 })
    await nextTick()

    expect(frameHeight(mounted)).toBe(30_000)
  })
})

describe('link interception (§7.6)', () => {
  it('emits a link from its own frame with the scheme verdict', async () => {
    harness = mount({ html: '<a href="https://example.test/">x</a>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-link', href: 'https://example.test/a' })
    await nextTick()

    expect(mounted.emitLink).toHaveBeenCalledWith({
      href: 'https://example.test/a',
      openable: true,
    })
  })

  it('marks a refused scheme as not openable rather than dropping it silently', async () => {
    // The page shows the URL and refuses to draw an "open" button. Dropping the event would leave
    // the user clicking a link that does nothing with no explanation.
    harness = mount({ html: '<a href="file:///C:/x">x</a>' })
    const mounted = harness

    post(mounted.fakeWindow, { type: 'mail-link', href: 'file:///C:/Windows/System32/calc.exe' })
    await nextTick()

    expect(mounted.emitLink).toHaveBeenCalledWith({
      href: 'file:///C:/Windows/System32/calc.exe',
      openable: false,
    })
  })

  it('ignores a link from another source', async () => {
    harness = mount({ html: '<a href="https://example.test/">x</a>' })
    const mounted = harness

    post({ other: true }, { type: 'mail-link', href: 'https://evil.test/' })
    await nextTick()

    expect(mounted.emitLink).not.toHaveBeenCalled()
  })
})

describe('blocked images', () => {
  it('reports the hosts it would not load', async () => {
    harness = mount({ html: '<img src="https://tracker.test/p.gif">' })
    await nextTick()

    expect(harness.emitBlocked).toHaveBeenCalled()
    const first = harness.emitBlocked.mock.calls[0]?.[0] as { urls: string[] } | undefined
    expect(first?.urls).toEqual(['https://tracker.test/p.gif'])
  })

  it('reports nothing for a body with no remote images', async () => {
    harness = mount({ html: '<p>plain</p>' })
    await nextTick()

    const first = harness.emitBlocked.mock.calls.at(-1)?.[0] as { urls: string[] } | undefined
    expect(first?.urls).toEqual([])
  })
})
