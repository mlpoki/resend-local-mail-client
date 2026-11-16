import { describe, expect, it } from 'vitest'
import {
  FOLDER_TABS,
  isUnread,
  receivedLabel,
  senderLabel,
  syncBadge,
} from '../../src/renderer/components/mail-list-format'
import { MAIL_FOLDERS } from '../../src/shared/schemas/mail'

/**
 * What a row says, and the three ways a naive version lies about it.
 *
 * These are presentation decisions, but two of them are claims about the user's data — the
 * time shown must be local and current-shaped, and the sender must not render as raw header
 * syntax — so they are tested rather than inspected by eye.
 */
describe('sender label', () => {
  it('shows the display name when the sender gave one', () => {
    expect(senderLabel('Ada Lovelace <ada@example.test>')).toBe('Ada Lovelace')
  })

  it('drops the quotes around a name that contains a comma', () => {
    // Resend quotes a display name containing a comma; showing the quotes in a narrow column
    // is noise.
    expect(senderLabel('"Lovelace, Ada" <ada@example.test>')).toBe('Lovelace, Ada')
  })

  it('shows the bare address when that is all there is', () => {
    expect(senderLabel('ada@example.test')).toBe('ada@example.test')
  })

  it('shows the address, not empty angle brackets, for `<>`', () => {
    expect(senderLabel('<ada@example.test>')).toBe('ada@example.test')
  })

  it('falls back rather than rendering a blank cell', () => {
    // A blank sender column reads as a rendering bug, not as "the header was empty".
    expect(senderLabel('')).toBe('（未知发件人）')
    expect(senderLabel('   ')).toBe('（未知发件人）')
    expect(senderLabel('<>')).toBe('（未知发件人）')
  })

  it('trims whitespace a header may carry', () => {
    expect(senderLabel('  ada@example.test  ')).toBe('ada@example.test')
  })
})

describe('received label', () => {
  const now = new Date('2026-11-16T14:30:00+08:00')

  it('says 刚刚 for something that just arrived', () => {
    // "0 分钟前" reads as a bug; the first minute is its own word.
    expect(receivedLabel('2026-11-16T14:29:50+08:00', now)).toBe('刚刚')
  })

  it('shows a time of day for today', () => {
    expect(receivedLabel('2026-11-16T09:05:00+08:00', now)).toBe('09:05')
  })

  it('shows a date and time earlier this year', () => {
    expect(receivedLabel('2026-11-01T09:05:00+08:00', now)).toBe('11月1日 09:05')
  })

  it('shows just the year for older mail', () => {
    expect(receivedLabel('2025-12-31T23:00:00+08:00', now)).toBe('2025-12-31')
  })

  it('renders in local time, not the stored UTC', () => {
    // The column is ISO-8601 UTC (`2026-11-16T06:05:00.000Z` is 14:05 in Taipei). Showing
    // the raw string would put a mail that arrived at lunchtime at 6am.
    const label = receivedLabel('2026-11-16T06:05:00.000Z', now)
    const local = new Date('2026-11-16T06:05:00.000Z')
    expect(label).toBe(`${String(local.getHours()).padStart(2, '0')}:05`)
  })

  it('keeps the raw value rather than inventing a date', () => {
    expect(receivedLabel('not-a-timestamp', now)).toBe('not-a-timestamp')
  })

  it('does not treat a future timestamp as 刚刚', () => {
    // Clock skew between the provider and the machine is real; a mail "5 minutes in the
    // future" should show its time, not pretend it just arrived.
    expect(receivedLabel('2026-11-16T14:35:00+08:00', now)).toBe('14:35')
  })
})

describe('unread emphasis', () => {
  it('is unread when the flag says so', () => {
    expect(isUnread({ isRead: false })).toBe(true)
  })

  it('is not unread once the flag flips', () => {
    // The store updates `isRead` optimistically on click, so this is the path that makes a
    // row's weight change immediately rather than after the write returns.
    expect(isUnread({ isRead: true })).toBe(false)
  })
})

describe('sync badge', () => {
  it('names a body that never arrived', () => {
    // §8's copy for RECEIVE_FAILED, on the row rather than in a banner.
    expect(syncBadge('failed')).toBe('内容未同步')
  })

  it('says nothing for a normal row', () => {
    expect(syncBadge('complete')).toBeNull()
    // `partial` means an inline image is missing, not that the body is: badging the row would
    // cry wolf on a mail the user can read.
    expect(syncBadge('partial')).toBeNull()
  })
})

describe('folder tabs', () => {
  it('lists §5"s four folders', () => {
    expect(FOLDER_TABS.map((tab) => tab.folder)).toEqual(['inbox', 'starred', 'archived', 'trash'])
    expect(FOLDER_TABS.map((tab) => tab.label)).toEqual(['收件箱', '星标', '归档', '回收站'])
  })

  it('uses exactly the four folders the schema allows', () => {
    // A tab naming a fifth folder would be refused by `mailListInput` at the router, so the
    // chip would appear clickable and answer INVALID_ARGUMENT.
    expect([...FOLDER_TABS.map((tab) => tab.folder)].sort()).toEqual([...MAIL_FOLDERS].sort())
  })
})
