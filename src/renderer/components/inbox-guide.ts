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
 * Three genuinely different situations, and the difference is the point:
 *
 *  - **A prerequisite is missing** (no key, no channel) → "收件还没开始". The guide
 *    bar above names which one.
 *  - **Synced, and the archive is empty** → "已同步，还没有来信". This is the honest
 *    "no mail yet": §4.3 counts it as its own state precisely so it is not confused
 *    with the case above.
 *  - **Not yet synced** (idle, or still on the first pass) → "还在同步" rather than
 *    claiming anything about the mail.
 *
 * `mailCount` is `null` when the report has not arrived yet, which reads as "not
 * known" and falls through to the neutral phrasing.
 */
export function inboxEmptyTitle(
  configured: boolean,
  receiving: boolean | null,
  syncState: 'idle' | 'syncing' | 'ok' | 'failed' | null = null,
  mailCount: number | null = null,
): string {
  if (!configured || receiving === false) return '收件还没开始'
  // A successful pass with a zero count is the only case that may claim emptiness.
  if (syncState === 'ok' && mailCount === 0) return '已同步，还没有来信'
  if (syncState === 'syncing' || syncState === 'idle' || syncState === null) return '正在同步…'
  // `failed`, or `ok` with a non-zero count that still reached here (the caller renders
  // the count block instead). Covers "the last pass failed, so completeness is unknown"
  // without pretending the archive is empty — the count only covers what was fetched.
  return syncState === 'failed' ? '上次同步没成功' : '这里还没有邮件'
}
