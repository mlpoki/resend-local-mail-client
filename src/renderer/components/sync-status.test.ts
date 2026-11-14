import { describe, expect, it } from 'vitest'
import { describeSync, syncBar, type SyncPresentationInput } from './sync-status'

/**
 * How the sync bar decides what to say.
 *
 * `Resend Local Mail Client 技术设计案.md` §4.3 and §8 make this a correctness requirement rather than
 * copywriting: the app must distinguish 已同步 / 正在同步 / 同步失败 / 存在未验证的历史
 * 缺口, and must never present "收件通道未开启" as "已同步但暂无来信". Both mistakes are
 * lies about the state of the user's mail, so the decision lives in a tested
 * function instead of in template branches.
 *
 * The inputs are the four booleans the status report actually carries; nothing here
 * infers a state from a message string.
 */

function input(overrides: Partial<SyncPresentationInput> = {}): SyncPresentationInput {
  return {
    state: 'ok',
    lastSuccessAt: '2026-11-07T12:00:00.000Z',
    lastAttemptAt: '2026-11-07T12:00:00.000Z',
    error: null,
    receiving: true,
    mailCount: 3,
    nextPollSeconds: 60,
    retryInSeconds: null,
    ...overrides,
  }
}

describe('sync bar · the four states', () => {
  it('says "synced" after a clean round', () => {
    expect(syncBar(input())).toMatchObject({ tone: 'ok' })
    expect(syncBar(input()).label).toContain('已同步')
  })

  it('says "syncing" while a round is running', () => {
    // §4.3's second state. It must not read as "已同步" (a previous round's result)
    // nor as "同步失败" (nothing failed).
    const bar = syncBar(input({ state: 'syncing' }))
    expect(bar.tone).toBe('progress')
    expect(bar.label).toContain('同步')
  })

  it('says what failed and keeps the last success time visible', () => {
    // A generic failure (a 5xx, a write failure) reads as "失败", not as "离线":
    // §8 distinguishes the network case, and blurring them tells the user to check a
    // connection that is fine.
    const bar = syncBar(
      input({
        state: 'failed',
        lastSuccessAt: '2026-11-07T09:00:00.000Z',
        error: { code: 'UNKNOWN_ERROR', message: 'database is locked' },
      }),
    )

    expect(bar.tone).toBe('warning')
    expect(bar.label).toContain('失败')
    // The last good sync still happened; hiding it would make the app forget.
    expect(bar.detail).toContain('2026-11-07T09:00:00.000Z')
  })

  it('offers a retry for a failure that retrying can fix', () => {
    const bar = syncBar(
      input({ state: 'failed', error: { code: 'UNKNOWN_ERROR', message: 'boom' } }),
    )

    expect(bar.action).toBe('retry')
  })

  it('reports a gap when an attempt failed after a success', () => {
    // §4.3's fourth state: "存在未验证的历史缺口". It is a *warning*, not an error,
    // because it is a statement about what cannot be verified — not about a failure
    // happening right now.
    const bar = syncBar(
      input({
        state: 'failed',
        lastSuccessAt: '2026-11-07T09:00:00.000Z',
        error: { code: 'NETWORK_ERROR', message: 'offline' },
      }),
    )

    expect(bar.gap).toBe(true)
    expect(bar.gapText).toContain('缺口')
  })

  it('does not claim a gap before there has ever been a success', () => {
    // A first-run failure is "从未成功过", which is a different and stronger
    // statement than "there may be a gap since the last success".
    const bar = syncBar(
      input({
        state: 'failed',
        lastSuccessAt: null,
        error: { code: 'AUTH_INVALID', message: 'no key' },
      }),
    )

    expect(bar.gap).toBe(false)
  })

  it('does not claim a gap when the failure is the credential one', () => {
    // The bar's job is sync state; a revoked key is already carried by the shell's
    // credential banner, and two banners saying the same thing is noise. What the
    // sync bar must still not do is claim a clean sync.
    const bar = syncBar(
      input({
        state: 'failed',
        lastSuccessAt: '2026-11-07T09:00:00.000Z',
        error: { code: 'AUTH_INVALID', message: 'API key is invalid' },
      }),
    )

    expect(bar.tone).toBe('warning')
    expect(bar.credentials).toBe(true)
  })
})

describe('sync bar · idle', () => {
  it('says "not synced yet" before the first attempt', () => {
    const bar = syncBar(
      input({ state: 'idle', lastSuccessAt: null, lastAttemptAt: null, mailCount: 0 }),
    )

    expect(bar.tone).toBe('muted')
    expect(bar.label).toContain('尚未同步')
  })
})

describe('sync bar · "no channel" versus "no mail"', () => {
  it('names the missing channel and points at the domain page', () => {
    // A-10 and B-13: this is not "no mail yet". The mail count is irrelevant, and
    // saying "已同步但暂无来信" here would be the exact lie the spec forbids.
    const bar = syncBar(input({ receiving: false, mailCount: 0, state: 'ok' }))

    expect(bar.label).toContain('收件通道')
    expect(bar.action).toBe('open-domains')
    expect(bar.label).not.toContain('暂无来信')
  })

  it('says "synced, no mail yet" when a channel exists and the count is zero', () => {
    // The other half of the pair. The difference between this and the case above is
    // `receiving`, which is why that flag is carried on the report at all.
    const bar = syncBar(input({ receiving: true, mailCount: 0, state: 'ok' }))

    expect(bar.label).toContain('已同步')
    expect(bar.detail).toContain('暂无来信')
    expect(bar.action).toBe('none')
  })

  it('does not accuse the user when the channel state is unknown', () => {
    // `null` is "not known" (a failed domain refresh). Firing the "configure your
    // domain" action on a network error would send the user to fix nothing.
    const bar = syncBar(input({ receiving: null, state: 'ok' }))

    expect(bar.action).toBe('none')
    expect(bar.label).not.toContain('收件通道')
  })
})

describe('sync bar · offline and rate limiting', () => {
  it('shows an offline line for a network failure', () => {
    // §8: NETWORK_ERROR → 顶部离线条，自动退避重试.
    const bar = syncBar(
      input({
        state: 'failed',
        error: { code: 'NETWORK_ERROR', message: 'offline' },
        retryInSeconds: 42,
      }),
    )

    expect(bar.offline).toBe(true)
    expect(bar.label).toContain('离线')
  })

  it('shows a retry countdown for a 429', () => {
    // §8: RATE_LIMITED → 「同步稍后继续」，显示重试倒计时.
    const bar = syncBar(
      input({
        state: 'failed',
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        retryInSeconds: 45,
      }),
    )

    expect(bar.retry).toBe(true)
    expect(bar.countdown).toBe('45 秒后重试')
  })

  it('does not show a countdown when there is no scheduled attempt', () => {
    // `pollBackgroundSeconds = 0` and the window unfocused: nothing is scheduled, so
    // promising "重试" would be a promise the app will not keep.
    const bar = syncBar(
      input({
        state: 'failed',
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        retryInSeconds: null,
      }),
    )

    expect(bar.retry).toBe(true)
    expect(bar.countdown).toBeNull()
  })

  it('formats a countdown of over a minute in minutes', () => {
    const bar = syncBar(
      input({
        state: 'failed',
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        retryInSeconds: 125,
      }),
    )

    expect(bar.countdown).toBe('2 分 5 秒后重试')
  })
})

describe('sync bar · the human detail line', () => {
  it('shows when the last success happened', () => {
    const detail = describeSync(input({ lastSuccessAt: '2026-11-07T12:00:00.000Z' }))
    expect(detail).toContain('2026-11-07T12:00:00.000Z')
  })

  it('says plainly when there has never been a success', () => {
    expect(describeSync(input({ lastSuccessAt: null }))).toContain('从未')
  })

  it('includes the mail count so "empty" is a fact', () => {
    expect(describeSync(input({ mailCount: 7 }))).toContain('7')
  })
})
