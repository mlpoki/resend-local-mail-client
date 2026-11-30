import { AppErrorException } from '../shared/errors'
import { MAX_OPENABLE_URL_LENGTH } from '../shared/schemas/link'

export { MAX_OPENABLE_URL_LENGTH }

/**
 * §7.6: "邮件内链接不直接跳转，确认后交系统浏览器".
 *
 * This is the main-process half of that rule. The renderer half is the frame intercepting the
 * click and the page asking the user; both of those are things a mail's markup can influence, so
 * the decision that actually touches the operating system is made here, once.
 *
 * Three separate gates, because each catches what the previous one cannot:
 *
 *  1. **`isAllowedNavigation`** (`window.ts`) — the app window never becomes a browser. Whatever
 *     the renderer or the frame asks for, a navigation anywhere but the bundled document is
 *     refused. It is not re-exported or aliased here: one function, one name, imported where used.
 *  2. **{@link screenExternalUrl}** — a URL that reaches the OS is `http(s)` or `mailto` and
 *     nothing else. Confirmation is the user's gate; this is the app's.
 *  3. **{@link createExternalLinkOpener}** — one function is the only place `shell.openExternal`
 *     is called, and a failure is reported rather than swallowed.
 *
 * The length bound lives in `shared/schemas/link.ts` with the Zod schema that enforces it, so the
 * schema and this screen cannot disagree about the limit.
 */

/** Why a URL was refused. `reason` rather than a bare boolean so the page can say *why*. */
export type ScreenVerdict =
  | { ok: true; url: string }
  | { ok: false; reason: 'scheme' | 'malformed' | 'too-long' }

/**
 * Decides whether a URL may be handed to the operating system.
 *
 * `URL` rather than a scheme regex, so the answer matches what the shell will actually parse:
 * `javascript:alert(1)` survives a regex but is a valid URL object with a `javascript:` protocol,
 * and a regex that tried to enumerate every dangerous scheme would be wrong the moment a new one
 * shipped.
 *
 * Protocol-relative (`//host/path`) and relative URLs are refused as `malformed`. Both are
 * resolvable URLs in principle, but not here: the renderer's own origin is a `file:` document, so
 * a relative link would resolve against the disk, which is the last thing a mail should reach.
 */
export function screenExternalUrl(raw: string): ScreenVerdict {
  const value = raw.trim()
  if (value.length === 0) return { ok: false, reason: 'malformed' }
  if (value.length > MAX_OPENABLE_URL_LENGTH) return { ok: false, reason: 'too-long' }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  // `mailto:` has no host, so this cannot be `host !== ''` for every allowed scheme.
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.hostname.length === 0) return { ok: false, reason: 'malformed' }
    return { ok: true, url: parsed.href }
  }
  if (parsed.protocol === 'mailto:') {
    if (parsed.pathname.length === 0) return { ok: false, reason: 'malformed' }
    return { ok: true, url: parsed.href }
  }

  return { ok: false, reason: 'scheme' }
}

export interface ExternalLinkOpenerDeps {
  /**
   * `shell.openExternal`.
   *
   * Typed as a single-argument function rather than accepting the shell object, so a later
   * `shell.openPath` or `shell.showItemInFolder` cannot be reached from here by mistake — the
   * same technique `core/attachments.ts` uses for `reveal`.
   */
  openExternal: (url: string) => Promise<void>
}

export interface ExternalLinkOpener {
  /** Opens one already-confirmed URL, or throws. */
  open(url: string): Promise<void>
}

/**
 * Builds the one thing allowed to ask the OS to open a URL.
 *
 * **A refused URL throws `UNKNOWN_ERROR`, not `INVALID_ARGUMENT`.** §8 scopes that second code to
 * "IPC 入参未通过 Zod", and by the time this runs the payload has already passed
 * `mailOpenLinkInput` — the URL is well-formed, it is the *scheme* that policy declines. Reaching
 * this at all means the renderer's `isOpenableLink` filter was bypassed (a bug, or a tampered
 * renderer), which is exactly what `UNKNOWN_ERROR` means: something happened that should not
 * have. The distinct reason is kept in the log by the IPC router, not shown to the user.
 *
 * **A shell failure becomes `UNKNOWN_ERROR` with generic copy.** The shell's message can contain
 * a local path — a Windows handler failure names the executable it tried — and §7.1's spirit is
 * that internal detail stays in the log.
 */
export function createExternalLinkOpener(deps: ExternalLinkOpenerDeps): ExternalLinkOpener {
  return {
    async open(url) {
      const verdict = screenExternalUrl(url)
      if (!verdict.ok) {
        // `INVALID_ARGUMENT` used to be thrown here. It was wrong: the payload is valid, the
        // *policy* refused it, and reusing the Zod code would send the renderer down the
        // "your input was malformed" path for a request that was shaped correctly.
        throw new AppErrorException('UNKNOWN_ERROR', `Refusing to open a ${verdict.reason} URL`)
      }

      try {
        await deps.openExternal(verdict.url)
      } catch {
        throw new AppErrorException('UNKNOWN_ERROR', 'Could not open the link')
      }
    },
  }
}
