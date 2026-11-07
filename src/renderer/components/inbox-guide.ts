/**
 * Which guide the inbox shows, as a decision rather than as template branches.
 *
 * The component renders these three outcomes; the rules live here so they can be
 * tested. This matters because the wrong answer is a *lie to the user*:
 * `docs/v1-scope.md` §9 and A-10 both forbid presenting "no receiving channel" as
 * "no mail yet", and equally forbid a bar that fires when the state is merely
 * unknown (a failed refresh) — that sends someone to fix nothing.
 */

/** What the inbox shows above its empty state. */
export type InboxGuide = 'credentials' | 'receiving' | 'none'

/**
 * Chooses the guide.
 *
 * Precedence is by what the user can act on: without a key nothing else can be
 * checked, so the credential bar wins. `receiving === null` means "not known"
 * and shows nothing rather than guessing.
 */
export function inboxGuide(configured: boolean, receiving: boolean | null): InboxGuide {
  if (!configured) return 'credentials'
  if (receiving === false) return 'receiving'
  return 'none'
}

/**
 * The empty-state headline.
 *
 * "收件还没开始" when a prerequisite is missing, "这里还没有邮件" only when the
 * app genuinely looked and found nothing. Same reason as {@link inboxGuide}: the
 * empty state must not claim there is no mail while the channel is broken.
 */
export function inboxEmptyTitle(configured: boolean, receiving: boolean | null): string {
  // Both prerequisites collapse to the same headline on purpose: to the user the
  // situation is identical ("receiving has not started"), and the guide bar above
  // names which prerequisite is missing.
  return configured && receiving !== false ? '这里还没有邮件' : '收件还没开始'
}
