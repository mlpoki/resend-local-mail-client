import { describe, expect, it } from 'vitest'
import { inboxEmptyTitle, inboxGuide } from '../../src/renderer/components/inbox-guide'

/**
 * The inbox's two prerequisite states.
 *
 * This is the branch a real account cannot exercise (its domain can receive, and
 * toggling that for a test would touch the user's Resend configuration), so it is
 * covered here. The negative control note matters: with the `receiving === false`
 * branch removed, these cases fail — unlike the E2E run, which cannot reach it.
 */
describe('inbox guide', () => {
  it('asks for credentials when there is no key', () => {
    expect(inboxGuide(false, null)).toBe('credentials')
    expect(inboxGuide(false, false)).toBe('credentials')
    expect(inboxGuide(false, true)).toBe('credentials')
  })

  it('asks for a domain when a key works but nothing can receive', () => {
    // A-10's strongest requirement: this must not read as "暂无来信".
    expect(inboxGuide(true, false)).toBe('receiving')
  })

  it('stays quiet when a channel exists', () => {
    expect(inboxGuide(true, true)).toBe('none')
  })

  it('stays quiet while the channel state is unknown', () => {
    // `null` means the list was never read or the refresh failed. Showing the bar
    // here would tell the user to fix a channel that may be perfectly fine.
    expect(inboxGuide(true, null)).toBe('none')
  })
})

describe('inbox empty headline', () => {
  it('does not claim there is no mail before the channel works', () => {
    expect(inboxEmptyTitle(false, null)).toBe('收件还没开始')
    expect(inboxEmptyTitle(true, false)).toBe('收件还没开始')
  })

  it('says "已同步，还没有来信" only after a clean pass counted zero', () => {
    // B-13's second half: this is its own state, and it must read differently from
    // both "收件还没开始" and "正在同步".
    expect(inboxEmptyTitle(true, true, 'ok', 0)).toBe('已同步，还没有来信')
    expect(inboxEmptyTitle(true, true, 'ok', 0)).not.toBe('收件还没开始')
  })

  it('does not claim emptiness while a pass is still running', () => {
    // A count of zero during the first pass means "nothing fetched yet", not "no
    // mail": claiming the latter would be wrong for the next 60 seconds.
    expect(inboxEmptyTitle(true, true, 'syncing', 0)).toBe('正在同步…')
    expect(inboxEmptyTitle(true, true, 'idle', 0)).toBe('正在同步…')
    expect(inboxEmptyTitle(true, true, null, null)).toBe('正在同步…')
  })

  it('does not claim emptiness after a failed pass', () => {
    // The count only covers what was fetched; a failed round may have missed mail
    // entirely, so an empty-looking archive proves nothing.
    const title = inboxEmptyTitle(true, true, 'failed', 0)
    expect(title).not.toContain('已同步')
    expect(title).not.toContain('还没有来信')
    // And it must be a distinct sentence, not the neutral one: the user needs to know
    // the last attempt did not succeed.
    expect(title).toBe('上次同步没成功')
  })

  it('keeps a neutral headline when the app looked and the count is unknown', () => {
    // `receiving === null` is "not known", but no guide is shown either, so the
    // neutral phrasing is the right one.
    expect(inboxEmptyTitle(true, null)).toBe('正在同步…')
  })
})
