import type { SyncStatusReport } from '../../shared/schemas/sync'

/**
 * What the sync bar says, as a decision rather than as template branches.
 *
 * `Resend Local Mail Client 技术设计案.md` §4.3 makes this a correctness requirement, not copywriting:
 * four states must be distinguishable (已同步 / 正在同步 / 同步失败 / 存在未验证的
 * 历史缺口), and "收件通道未开启" must never be presented as "已同步但暂无来信". Both
 * mistakes are lies about the user's mail, so the rules live in a function that a
 * test can call.
 *
 * The bar's job is *sync* state. A revoked key belongs to the shell's credential
 * banner, so this reports `credentials: true` and lets the caller decide whether to
 * duplicate the message — it never pretends the sync was clean.
 */

export type SyncTone = 'muted' | 'ok' | 'progress' | 'warning'

/** Where the bar's action button points, if anywhere. */
export type SyncAction = 'none' | 'open-domains' | 'open-credentials' | 'retry'

export interface SyncPresentationInput extends SyncStatusReport {}

export interface SyncBar {
  tone: SyncTone
  /** One short sentence: the state itself. */
  label: string
  /** A second line with the facts behind the label, or `null`. */
  detail: string | null
  action: SyncAction
  /** True when the bar is about a network outage (§8's 离线条). */
  offline: boolean
  /** True when the bar is about rate limiting (§8's 重试倒计时). */
  retry: boolean
  /** "45 秒后重试", or `null` when nothing is scheduled. */
  countdown: string | null
  /** True when an attempt failed after an earlier success, so a gap is unverified. */
  gap: boolean
  /** The gap sentence, or `null`. */
  gapText: string | null
  /** True when the underlying cause is the API key rather than the network or Resend. */
  credentials: boolean
}

function formatCountdown(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} 秒后重试`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0
    ? `${String(minutes)} 分钟后重试`
    : `${String(minutes)} 分 ${String(rest)} 秒后重试`
}

/**
 * The "there may be a gap" warning.
 *
 * Only claims a gap when there *was* a success: with no success on record the honest
 * statement is "尚未同步", which is stronger and already says everything. A gap is a
 * statement about the interval between a known-good point and now.
 */
function gapOf(input: SyncPresentationInput): boolean {
  return input.state === 'failed' && input.lastSuccessAt !== null
}

export function describeSync(input: SyncPresentationInput): string {
  const parts: string[] = []
  parts.push(
    input.lastSuccessAt === null
      ? '从未成功同步过'
      : `上次成功 ${input.lastSuccessAt}`,
  )
  parts.push(input.mailCount === 0 ? '本地暂无邮件' : `本地 ${String(input.mailCount)} 封`)
  return parts.join(' · ')
}

export function syncBar(input: SyncPresentationInput): SyncBar {
  const gap = gapOf(input)
  const credentials =
    input.error !== null &&
    (input.error.code === 'AUTH_INVALID' || input.error.code === 'AUTH_PERMISSION_DENIED')
  const offline = input.error !== null && input.error.code === 'NETWORK_ERROR'
  const retry = input.error !== null && input.error.code === 'RATE_LIMITED'

  const base = {
    offline,
    retry,
    gap,
    credentials,
    gapText: gap
      ? '存在未验证的历史缺口：上次成功之后可能还有没同步下来的来信，恢复连接后会自动补齐。'
      : null,
    // Only promise a countdown when an attempt is actually scheduled. With
    // `pollBackgroundSeconds = 0` and the window unfocused nothing is, and a
    // ticking promise would be a lie.
    countdown:
      retry && input.retryInSeconds !== null ? formatCountdown(input.retryInSeconds) : null,
  }

  // A missing channel outranks every sync outcome: no amount of polling can produce
  // mail, so naming the cause is what lets the user fix it. Deliberately checked
  // before `mailCount`, because "0 unread" here is not "no mail yet".
  if (input.receiving === false) {
    return {
      ...base,
      tone: 'warning',
      label: '收件通道未开启，收不到新邮件。',
      detail: '需要一个已开启 Receiving 的域名，并加上它要求的 MX 记录。',
      action: 'open-domains',
    }
  }

  if (input.state === 'syncing') {
    return {
      ...base,
      tone: 'progress',
      label: '正在同步…',
      detail: describeSync(input),
      action: 'none',
    }
  }

  if (input.state === 'idle') {
    return {
      ...base,
      tone: 'muted',
      label: '尚未同步。',
      detail: describeSync(input),
      action: 'none',
    }
  }

  if (input.state === 'failed') {
    // The credential case points at the banner's fix rather than repeating its
    // sentence; the sync bar still says the sync did not happen.
    if (credentials) {
      return {
        ...base,
        tone: 'warning',
        label: '同步失败：API Key 不可用。',
        detail: describeSync(input),
        action: 'open-credentials',
      }
    }
    if (offline) {
      return {
        ...base,
        tone: 'warning',
        label: '离线，同步已暂停。',
        // No action button: the scheduler's next tick *is* the retry, so offering one
        // would either duplicate it or promise something the app will not do sooner.
        detail: base.countdown ?? describeSync(input),
        action: 'none' as const,
      }
    }
    if (retry) {
      return {
        ...base,
        tone: 'warning',
        label: '同步稍后继续：Resend 暂时限流。',
        detail: base.countdown ?? describeSync(input),
        action: 'none',
      }
    }
    return {
      ...base,
      tone: 'warning',
      label: '同步失败。',
      // Both facts matter: what went wrong *and* how far behind the archive is. Showing
      // only the error would hide the last success, which is the one number that tells
      // the user whether they have missed anything.
      detail: `${input.error?.message ?? '未知原因'} · ${describeSync(input)}`,
      action: 'retry',
    }
  }

  // `ok`. The zero-mail case is its own sentence: "已同步但暂无来信" is a claim the
  // user needs to be able to trust, which is exactly why `receiving === false` was
  // handled above rather than folding into this branch.
  return {
    ...base,
    tone: 'ok',
    label: '已同步。',
    detail: input.mailCount === 0 ? `${describeSync(input)} · 暂无来信` : describeSync(input),
    action: 'none',
  }
}
