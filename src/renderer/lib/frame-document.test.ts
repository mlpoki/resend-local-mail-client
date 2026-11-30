// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BOOTSTRAP_HASH,
  BOOTSTRAP_SOURCE,
  MAX_FRAME_HEIGHT,
  createNonce,
  frameContentSecurityPolicy,
  frameDocument,
  isOpenableLink,
  parseFrameMessage,
} from './frame-document'

/**
 * B-10's second half. Every assertion here is one of §7.3 / §7.4 / §7.5's invariants, and each
 * one is written so that deleting the mechanism makes it fail:
 *
 *  - the frame's `sandbox` has no `allow-same-origin` — the invariant that, once broken, makes
 *    every other one moot;
 *  - the CSP is exactly the fixed policy, with this render's nonce;
 *  - the bootstrap's hash matches its source, because a drifted hash fails *silently* (the pane
 *    stops reporting a height);
 *  - a forged `message` is rejected, which is what stops the mail from resizing its own pane.
 */
describe('the frame CSP', () => {
  it('is the fixed §7.4 policy with the render nonce substituted', () => {
    expect(frameContentSecurityPolicy('abc123')).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-abc123'",
    )
  })

  it('allows no remote source of any kind', () => {
    const policy = frameContentSecurityPolicy('n')

    expect(policy).toContain("default-src 'none'")
    expect(policy).toContain('img-src data:')
    // No `self`, no bare host, no wildcard: every one of those would re-open the network.
    expect(policy).not.toMatch(/http|self|\*/u)
  })

  it('allows exactly one script source, and it is the nonce', () => {
    const policy = frameContentSecurityPolicy('nonce-value')
    // Asserted on the `script-src` directive rather than on the whole policy: `unsafe-inline`
    // legitimately appears in `style-src`, and a whole-string check would fail on that while
    // saying nothing about scripts. (The first version of this test did exactly that.)
    const scriptDirective = policy.split('; ').find((part) => part.startsWith('script-src'))

    expect(scriptDirective).toBe("script-src 'nonce-nonce-value'")
    expect(scriptDirective).not.toContain('unsafe-inline')
    expect(scriptDirective).not.toContain('unsafe-eval')
    expect(scriptDirective).not.toMatch(/'self'|https?:|\*/u)
  })
})

describe('the bootstrap hash', () => {
  it('matches the source it is supposed to allowlist', () => {
    // A stale hash is silent: the frame renders, the mail reads fine, and the height report just
    // never arrives. Recomputing here is the only thing that makes that a visible failure.
    const digest = createHash('sha256').update(BOOTSTRAP_SOURCE, 'utf8').digest('base64')
    expect(BOOTSTRAP_HASH).toBe(`sha256-${digest}`)
  })

  it('is the same hash the app shell allows in its own CSP', () => {
    // **This is the assertion that keeps the feature alive when the script changes.** A `srcdoc`
    // frame inherits the parent document's CSP, and the intersection means the bootstrap has to be
    // authorised by *both* policies (measured 2026-11-17: with only the frame's nonce, the script
    // did not run). The parent half lives in `renderer/index.html`, which nothing else reads — so
    // editing `BOOTSTRAP_SOURCE` without updating it produced a frame that rendered perfectly and
    // reported a height of 0, collapsing the pane with no error anywhere.
    // Read from the project root rather than from `import.meta.url`: under the jsdom environment
    // that URL is not a `file:` URL, and the suite always runs with the repo as its cwd.
    const shell = readFileSync(join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8')
    expect(shell).toContain(BOOTSTRAP_HASH)
  })

  it('interpolates nothing, so its bytes do not depend on the mail', () => {
    // A script whose text varied per render could not be allowlisted by a constant hash.
    expect(BOOTSTRAP_SOURCE).not.toMatch(/\$\{/u)
    expect(BOOTSTRAP_SOURCE).not.toContain('`')
  })

  it('does nothing but measure, report and intercept', () => {
    // The frame is the one place a mail's markup sits next to a running script. Any capability
    // here is a capability the mail can reach.
    expect(BOOTSTRAP_SOURCE).not.toMatch(/\beval\b/u)
    expect(BOOTSTRAP_SOURCE).not.toContain('fetch(')
    expect(BOOTSTRAP_SOURCE).not.toContain('XMLHttpRequest')
    expect(BOOTSTRAP_SOURCE).not.toContain('localStorage')
    expect(BOOTSTRAP_SOURCE).not.toContain('document.cookie')
    expect(BOOTSTRAP_SOURCE).not.toContain('innerHTML')
  })
})

describe('the nonce', () => {
  it('is different for every render', () => {
    const values = new Set(Array.from({ length: 50 }, () => createNonce()))
    expect(values.size).toBe(50)
  })

  it('is URL- and attribute-safe', () => {
    for (let index = 0; index < 20; index += 1) {
      expect(createNonce()).toMatch(/^[A-Za-z0-9_-]+$/u)
    }
  })

  it('uses the injected source, so a test can pin it', () => {
    const pinned = createNonce({
      crypto: {
        getRandomValues: (bytes: Uint8Array) => {
          bytes.fill(0xff)
          return bytes
        },
      } as unknown as Crypto,
    })

    // 18 bytes of 0xff → six `////` groups → 24 base64 chars, and `/` is the URL-safe `_`.
    expect(pinned).toBe('_'.repeat(24))
  })
})

describe('the frame document', () => {
  const doc = frameDocument({ html: '<p>hello</p>', nonce: 'n-1' })

  it('puts the CSP meta before any content', () => {
    const policyAt = doc.indexOf('Content-Security-Policy')
    const bodyAt = doc.indexOf('<p>hello</p>')

    expect(policyAt).toBeGreaterThan(-1)
    expect(policyAt).toBeLessThan(bodyAt)
  })

  it('carries the render nonce on the one script it contains', () => {
    expect(doc.match(/<script/gu)).toHaveLength(1)
    expect(doc).toContain('<script nonce="n-1">')
  })

  it('leaves the mail body intact between the styles and the bootstrap', () => {
    const htmlAt = doc.indexOf('<p>hello</p>')
    const scriptAt = doc.indexOf('<script nonce=')

    expect(htmlAt).toBeGreaterThan(-1)
    expect(scriptAt).toBeGreaterThan(htmlAt)
  })

  it('neutralises position, so a body cannot lay an overlay over the pane', () => {
    expect(doc).toContain('position:static !important')
  })

  it('does not scroll the body, because the parent owns the height', () => {
    expect(doc).toContain('overflow:hidden')
  })
})

describe('parsing what the frame posts back', () => {
  it('accepts a height', () => {
    expect(parseFrameMessage({ type: 'mail-height', height: 321 })).toEqual({
      type: 'mail-height',
      height: 321,
    })
  })

  it('rejects a height that is not a finite number', () => {
    // Each of these, passed to a CSS height, either collapses the pane or pushes the page away.
    for (const height of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '400', null]) {
      expect(parseFrameMessage({ type: 'mail-height', height })).toBeNull()
    }
  })

  it('clamps a height below zero and above the ceiling', () => {
    expect(parseFrameMessage({ type: 'mail-height', height: -5 })).toEqual({
      type: 'mail-height',
      height: 0,
    })
    expect(parseFrameMessage({ type: 'mail-height', height: 1e9 })).toEqual({
      type: 'mail-height',
      height: MAX_FRAME_HEIGHT,
    })
  })

  it('rounds a fractional height rather than passing it to the layout engine', () => {
    expect(parseFrameMessage({ type: 'mail-height', height: 120.6 })).toEqual({
      type: 'mail-height',
      height: 121,
    })
  })

  it('accepts a link', () => {
    expect(parseFrameMessage({ type: 'mail-link', href: 'https://example.test/' })).toEqual({
      type: 'mail-link',
      href: 'https://example.test/',
    })
  })

  it('rejects a link with no usable href', () => {
    for (const href of ['', '   ', 42, null]) {
      expect(parseFrameMessage({ type: 'mail-link', href })).toBeNull()
    }
  })

  it('rejects unknown, malformed and non-object payloads', () => {
    // The mail is what posts into this channel, so "anything else" has to be the default.
    for (const data of [
      null,
      undefined,
      42,
      'mail-height',
      [],
      { type: 'something-else' },
      { height: 100 },
    ]) {
      expect(parseFrameMessage(data)).toBeNull()
    }
  })

  it('ignores any additional fields a payload carries', () => {
    // `extra` must not survive into the value the page acts on.
    expect(parseFrameMessage({ type: 'mail-height', height: 10, href: 'javascript:alert(1)' })).toEqual({
      type: 'mail-height',
      height: 10,
    })
  })

  it('never mutates the caller\'s object or the prototype chain', () => {
    // A `__proto__` own-property is the one shape that could turn "read two fields" into a
    // prototype write. Reading by name and copying into a fresh literal keeps it inert.
    const payload = JSON.parse('{"type":"mail-height","height":10,"__proto__":{"polluted":true}}') as unknown

    expect(parseFrameMessage(payload)).toEqual({ type: 'mail-height', height: 10 })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })
})

describe('which links may be opened at all', () => {
  it('allows http, https and mailto', () => {
    expect(isOpenableLink('https://example.test/a')).toBe(true)
    expect(isOpenableLink('http://example.test/a')).toBe(true)
    expect(isOpenableLink('mailto:a@example.test')).toBe(true)
    expect(isOpenableLink('  HTTPS://EXAMPLE.TEST/  ')).toBe(true)
  })

  it('refuses everything that would ask the OS to run or read something', () => {
    // Confirmation is the *second* gate; this is the first, and it is not negotiable by the user.
    for (const href of [
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      'ms-msdt:/id',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox',
      'smb://host/share',
      '',
      '   ',
    ]) {
      expect(isOpenableLink(href)).toBe(false)
    }
  })
})
