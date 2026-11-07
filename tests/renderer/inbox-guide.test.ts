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

  it('says there is no mail only when the app actually looked', () => {
    expect(inboxEmptyTitle(true, true)).toBe('这里还没有邮件')
    // Unknown is not "looked and found nothing", but it is also not "broken": the
    // neutral headline is correct here because no guide is shown either.
    expect(inboxEmptyTitle(true, null)).toBe('这里还没有邮件')
  })
})
