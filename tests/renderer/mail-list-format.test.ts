import { describe, expect, it } from 'vitest'
import {
  ADDRESS_CHIP_LIMIT,
  FOLDER_TABS,
  isTypingTarget,
  isUnread,
  moveFocus,
  receivedLabel,
  senderLabel,
  syncBadge,
  visibleChips,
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
  it('lists the five folders with unread after inbox', () => {
    expect(FOLDER_TABS.map((tab) => tab.folder)).toEqual(['inbox', 'unread', 'starred', 'archived', 'trash'])
    expect(FOLDER_TABS.map((tab) => tab.label)).toEqual(['收件箱', '未读', '星标', '归档', '回收站'])
  })

  it('uses exactly the folders the schema allows', () => {
    // A tab naming an unknown folder would be refused by `mailListInput` at the router, so the
    // chip would appear clickable and answer INVALID_ARGUMENT.
    expect([...FOLDER_TABS.map((tab) => tab.folder)].sort()).toEqual([...MAIL_FOLDERS].sort())
  })
})

describe('keyboard movement', () => {
  it('moves down one row at a time', () => {
    expect(moveFocus(0, 'down', 5)).toEqual({ index: 1, loadMore: false })
    expect(moveFocus(3, 'down', 5)).toEqual({ index: 4, loadMore: false })
  })

  it('moves up one row at a time', () => {
    expect(moveFocus(4, 'up', 5)).toEqual({ index: 3, loadMore: false })
  })

  it('stops at the top instead of wrapping to the bottom', () => {
    // Wrapping would read as a jump into unrelated mail; every mail client stops here.
    expect(moveFocus(0, 'up', 5)).toEqual({ index: 0, loadMore: false })
  })

  it('asks for the next page at the bottom instead of stopping', () => {
    // The list is paged, so "nothing below" almost always means "not loaded yet". Keeping the
    // cursor put means the next `down` continues into the new rows rather than skipping them.
    expect(moveFocus(4, 'down', 5)).toEqual({ index: 4, loadMore: true })
  })

  it('starts at the newest row when nothing is selected', () => {
    // A reader who tabs into the list and presses ↓ wants the newest mail, not the oldest.
    expect(moveFocus(null, 'down', 5)).toEqual({ index: 4, loadMore: false })
    expect(moveFocus(null, 'up', 5)).toEqual({ index: 0, loadMore: false })
  })

  it('does nothing on an empty list', () => {
    expect(moveFocus(null, 'down', 0)).toEqual({ index: null, loadMore: false })
    expect(moveFocus(0, 'up', 0)).toEqual({ index: null, loadMore: false })
  })
})

describe('typing target', () => {
  /**
   * The guard that decides whether an arrow key belongs to the list or to a text field.
   *
   * It lives here rather than inline in the component so the selector can be exercised without a
   * DOM, and because getting it wrong is invisible until someone tries to move the caret in the
   * search box — which, on 2026-11-17, the first e2e draft did not actually test (it dispatched
   * from a row instead of the input, so it asserted the opposite of what it claimed).
   */
  it('yields to inputs, textareas and contenteditable, and to nothing else', () => {
    expect(isTypingTarget({ tagName: 'INPUT', isContentEditable: false, closest: () => ({}) })).toBe(true)
    expect(isTypingTarget({ tagName: 'TEXTAREA', isContentEditable: false, closest: () => ({}) })).toBe(true)
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true, closest: () => ({}) })).toBe(true)
    // A row button is not a typing target: that is the case navigation exists for.
    expect(isTypingTarget({ tagName: 'BUTTON', isContentEditable: false, closest: () => null })).toBe(false)
  })
})

describe('address chip collapsing', () => {
  function chips(count: number) {
    return Array.from({ length: count }, (_unused, index) => ({ address: `a${String(index)}@x.test` }))
  }

  it('shows everything when the list is short', () => {
    const slice = visibleChips(chips(3), null, false)

    expect(slice.shown).toHaveLength(3)
    expect(slice.hidden).toBe(0)
    // No toggle when there is nothing to reveal: a control that does nothing is worse than none.
    expect(slice.toggleLabel).toBeNull()
  })

  it('collapses past the limit and counts what is hidden', () => {
    // 24 chips is what the real account held on 2026-11-17, before the first mail was visible.
    const slice = visibleChips(chips(24), null, false)

    expect(slice.shown).toHaveLength(ADDRESS_CHIP_LIMIT)
    expect(slice.hidden).toBe(24 - ADDRESS_CHIP_LIMIT)
    expect(slice.toggleLabel).toBe(`还有 ${String(24 - ADDRESS_CHIP_LIMIT)} 个地址`)
  })

  it('shows everything once expanded', () => {
    const slice = visibleChips(chips(24), null, true)

    expect(slice.shown).toHaveLength(24)
    expect(slice.hidden).toBe(0)
  })

  it('pulls the active chip into view when it would be hidden', () => {
    // Otherwise the applied filter is invisible, and clearing it means expanding first.
    const all = chips(24)
    const target = all[20]
    if (target === undefined) throw new Error('fixture is too short')

    const slice = visibleChips(all, target.address, false)

    expect(slice.shown.some((chip) => chip.address === target.address)).toBe(true)
    expect(slice.hidden).toBe(24 - ADDRESS_CHIP_LIMIT - 1)
  })

  it('does not duplicate the active chip when it is already visible', () => {
    const all = chips(24)
    const first = all[0]
    if (first === undefined) throw new Error('fixture is too short')

    const slice = visibleChips(all, first.address, false)

    expect(slice.shown).toHaveLength(ADDRESS_CHIP_LIMIT)
    expect(slice.shown.filter((chip) => chip.address === first.address)).toHaveLength(1)
  })

  it('does not treat the limit as exclusive', () => {
    // Exactly the limit must not offer a toggle: `hidden` would be 0 and the label would lie.
    const slice = visibleChips(chips(ADDRESS_CHIP_LIMIT), null, false)

    expect(slice.hidden).toBe(0)
    expect(slice.toggleLabel).toBeNull()
  })
})
