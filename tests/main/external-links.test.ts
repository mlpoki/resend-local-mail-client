import { describe, expect, it, vi } from 'vitest'
import {
  MAX_OPENABLE_URL_LENGTH,
  createExternalLinkOpener,
  screenExternalUrl,
} from '../../src/main/external-links'
import { AppErrorException } from '../../src/shared/errors'

/**
 * B-10's last rule (§7.6): "邮件内链接不直接跳转，确认后交系统浏览器".
 *
 * The confirmation itself is the renderer's dialog, which a unit test cannot meaningfully press.
 * What *can* be pinned — and what actually protects the user — is every check that surrounds it:
 *
 *  - `shell.openExternal` is only ever reached through one function, with an `http(s)`/`mailto`
 *    URL, so a `file:` or `ms-msdt:` link cannot become a program launch;
 *  - a failure to open is reported, not swallowed (a silent "nothing happened" after the user
 *    pressed 打开 is indistinguishable from a bug).
 *
 * The window-navigation guard this file used to cover is `isAllowedNavigation`, and its own tests
 * live in `tests/main/window.test.ts` beside it. Asserting it from here meant this module had to
 * re-export it under a second name; one function, one name, one test file.
 */
describe('which URLs may reach the OS', () => {
  it('allows http, https and mailto', () => {
    expect(screenExternalUrl('https://example.test/a?b=1').ok).toBe(true)
    expect(screenExternalUrl('http://example.test/').ok).toBe(true)
    expect(screenExternalUrl('mailto:ada@example.test').ok).toBe(true)
  })

  it('refuses a scheme that would run or read something local', () => {
    // The user is asked before any of these; the point is that being asked does not make it a
    // reasonable thing for the app to do. `file:` reads the disk and `ms-` handlers can start a
    // program with attacker-chosen arguments.
    for (const url of [
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      'ms-msdt:/id PCWDiagnostic',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'smb://host/share',
      'ftp://example.test/',
    ]) {
      const verdict = screenExternalUrl(url)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toBe('scheme')
    }
  })

  it('refuses anything that is not a parseable absolute URL', () => {
    for (const url of ['', '   ', 'not a url', '//example.test/protocol-relative', '/relative']) {
      const verdict = screenExternalUrl(url)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toBe('malformed')
    }
  })

  it('refuses a URL long enough to be a denial of service against the shell handler', () => {
    const huge = `https://example.test/${'a'.repeat(MAX_OPENABLE_URL_LENGTH)}`
    const verdict = screenExternalUrl(huge)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe('too-long')
  })

  it('normalises away surrounding whitespace rather than passing it through', () => {
    const verdict = screenExternalUrl('  https://example.test/a  ')
    expect(verdict.ok).toBe(true)
    if (verdict.ok) expect(verdict.url).toBe('https://example.test/a')
  })
})

describe('the opener', () => {
  it('hands an allowed URL to openExternal exactly once', async () => {
    const openExternal = vi.fn(async () => undefined)
    const opener = createExternalLinkOpener({ openExternal })

    // `open` resolves to `void`: the renderer already knows the URL it asked for, and an echo
    // would invite it to trust the reply instead of the click.
    await expect(opener.open('https://example.test/a')).resolves.toBeUndefined()
    expect(openExternal).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledWith('https://example.test/a')
  })

  it('never calls the shell for a refused URL', async () => {
    const openExternal = vi.fn(async () => undefined)
    const opener = createExternalLinkOpener({ openExternal })

    await expect(opener.open('file:///C:/Windows/System32/calc.exe')).rejects.toMatchObject({
      code: 'UNKNOWN_ERROR',
    })
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('reports a refused URL as an unexpected failure, not as bad input', async () => {
    // **The code matters, and the first version got it wrong.** §8 scopes `INVALID_ARGUMENT` to
    // "IPC 入参未通过 Zod", but by the time this runs the payload *has* passed `mailOpenLinkInput`:
    // the URL is well formed and it is the scheme that policy declines. Reaching here at all means
    // the renderer's own filter was bypassed, which is `UNKNOWN_ERROR`, not "your input was bad".
    const opener = createExternalLinkOpener({ openExternal: async () => undefined })

    for (const url of ['javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'not a url']) {
      await expect(opener.open(url)).rejects.toMatchObject({ code: 'UNKNOWN_ERROR' })
    }
  })

  it('surfaces a shell failure as an app error rather than a silent no-op', async () => {
    // §8: the user pressed 打开 and expects something to happen. An `ok` here would be a lie.
    const opener = createExternalLinkOpener({
      openExternal: async () => {
        throw new Error('no handler for scheme')
      },
    })

    await expect(opener.open('https://example.test/a')).rejects.toBeInstanceOf(AppErrorException)
    await expect(opener.open('https://example.test/a')).rejects.toMatchObject({
      code: 'UNKNOWN_ERROR',
    })
  })

  it('does not leak the shell error message to the caller', async () => {
    const opener = createExternalLinkOpener({
      openExternal: async () => {
        throw new Error('C:\\Users\\someone\\secret path')
      },
    })

    await expect(opener.open('https://example.test/a')).rejects.toMatchObject({
      message: expect.not.stringContaining('secret path'),
    })
  })
})
