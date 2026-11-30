import { z } from 'zod'

/**
 * `mail.openLink` (B-10, §7.6).
 *
 * ## Why this channel exists, and why it is not drift
 *
 * §5's table is closed — "不在上表的通道一律不存在" — and this is a deliberate addition to it.
 * §7.6 requires that a link inside a mail body open in the system browser *after confirmation*,
 * and the renderer cannot do that: `shell.openExternal` lives in the main process, and exposing
 * `shell` to the renderer would break §7.2 ("Renderer 只能通过白名单通道与主进程通信"). Without a
 * channel the rule is unimplementable, so the addition is the rule being honoured rather than a
 * feature being bolted on.
 *
 * The alternative — navigating the app window to the link — is what the rest of §7 exists to
 * prevent, and `isNavigableInThisWindow` refuses it.
 *
 * ## Why the payload is only a URL
 *
 * The confirmation happens in the renderer (it is a dialog the *user* answers). This channel is
 * the second gate: it re-screens the URL and refuses anything that is not `http(s)`/`mailto`, so
 * a tampered renderer cannot use it as a general-purpose "run this" primitive. The request
 * carries nothing else — no target window, no options, no shell flag.
 */
/**
 * The longest URL this channel will accept.
 *
 * Exported and imported by `main/external-links.ts` instead of being written in both places. It
 * was two literals with two explanations, and the duplication had a concrete cost: the Zod bound
 * runs first, so the screen's own `'too-long'` verdict could never be reached from the IPC path —
 * a branch that looked like a defence and was dead code.
 *
 * The bound exists for the OS, not for the mail: a URL of unbounded length is handed to a shell
 * handler in another process the app cannot time out.
 */
export const MAX_OPENABLE_URL_LENGTH = 8_192

export const mailOpenLinkInput = z.strictObject({
  url: z.string().min(1).max(MAX_OPENABLE_URL_LENGTH),
})

export type MailOpenLinkInput = z.infer<typeof mailOpenLinkInput>
