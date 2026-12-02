import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from './temporary-database'
import { listAddresses, setAddressPreference } from '../../src/main/db/addresses.repo'
import { listMail } from '../../src/main/db/mail.query'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-09: `address.list` groups the archive by landing address.
 *
 * Three rules from §4 and V-001 §2, each with the failure it prevents:
 *
 *  1. **Group on the lower-cased address.** `mime.normaliseRecipients` already lower-cases
 *     on the way in, so the two halves agree; a mixed-case row would split one address into
 *     two entries in the filter and make half its history unreachable.
 *  2. **`received_for` is the landing address, not `to`.** V-001 §2 measured that a
 *     catch-all mail's `to` is whatever the *sender* wrote, so grouping on `to` would spread
 *     one address across a hundred spellings. `mail.repo` stores `received_for` under
 *     `kind='to'` precisely so this query has one column to read.
 *  3. **Deleted mail is excluded.** A trashed mail still exists, but the filter is "which
 *     addresses do I receive at", and counting mail the user threw away inflates it.
 *
 * Ordering is by `lastReceivedAt` descending — the address that just received something is
 * the one worth clicking.
 */
afterEach(cleanupDatabases)

function insertMail(
  database: MailDatabase,
  values: {
    id: string
    receivedAt: string
    addresses: readonly { address: string; kind?: 'to' | 'cc' | 'bcc' }[]
    deletedAt?: string | null
  },
): void {
  database
    .prepare(
      `INSERT INTO received_emails
         (id, resend_email_id, thread_id, from_address, subject, search_text,
          received_at, created_at, deleted_at)
       VALUES (?, ?, ?, 'sender@example.test', 's', 's', ?, ?, ?)`,
    )
    .run(values.id, `re-${values.id}`, `t-${values.id}`, values.receivedAt, values.receivedAt, values.deletedAt ?? null)

  const recipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )
  for (const entry of values.addresses) recipient.run(values.id, entry.address, entry.kind ?? 'to')
}

describe('address aggregation', () => {
  it('groups mail by landing address with a count and the newest arrival', async () => {
    const database = freshDatabase('addresses-basic-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T12:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm3',
      receivedAt: '2026-11-16T11:00:00.000Z',
      addresses: [{ address: 'b@inbox.test' }],
    })

    expect(listAddresses(database)).toEqual([
      { address: 'a@inbox.test', count: 2, lastReceivedAt: '2026-11-16T12:00:00.000Z' },
      { address: 'b@inbox.test', count: 1, lastReceivedAt: '2026-11-16T11:00:00.000Z' },
    ])
  })

  it('counts a mail once even when the address appears under to and cc', async () => {
    const database = freshDatabase('addresses-dup-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [
        { address: 'a@inbox.test', kind: 'to' },
        { address: 'a@inbox.test', kind: 'cc' },
      ],
    })

    // Two recipient rows, one mail: a plain `COUNT(*)` would report 2 and disagree with the
    // list the address filter actually shows.
    expect(listAddresses(database)).toEqual([
      { address: 'a@inbox.test', count: 1, lastReceivedAt: '2026-11-16T10:00:00.000Z' },
    ])
  })

  it('treats different casing as one address, reporting the stored lower-case form', async () => {
    const database = freshDatabase('addresses-case-')
    // The repository lower-cases on write; this row is what a hand-edited or legacy
    // database could still contain, and grouping must not depend on the write path holding.
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'A@Inbox.Test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T11:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })

    expect(listAddresses(database)).toEqual([
      { address: 'a@inbox.test', count: 2, lastReceivedAt: '2026-11-16T11:00:00.000Z' },
    ])
  })

  it('excludes deleted mail from both the count and the newest arrival', async () => {
    const database = freshDatabase('addresses-deleted-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T12:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
      deletedAt: '2026-11-16T12:30:00.000Z',
    })

    // The newest live arrival is 10:00, not the deleted 12:00: a deleted mail must not make
    // the address look fresher than it is.
    expect(listAddresses(database)).toEqual([
      { address: 'a@inbox.test', count: 1, lastReceivedAt: '2026-11-16T10:00:00.000Z' },
    ])
  })

  it('leaves archived mail out, so the chip count matches the list it opens', async () => {
    const database = freshDatabase('addresses-archived-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T11:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    database.prepare("UPDATE received_emails SET is_archived = 1 WHERE id = 'm2'").run()

    // A chip opens exactly one list — `folder: 'inbox'` — so its number has to equal that
    // list's length. The first implementation counted archived mail too and would have said 2
    // over a list of 1; archived mail is reachable instead through the 归档 tab plus the same
    // address filter.
    expect(listAddresses(database)).toEqual([
      { address: 'a@inbox.test', count: 1, lastReceivedAt: '2026-11-16T10:00:00.000Z' },
    ])
  })

  it('agrees with the inbox list for the same address', async () => {
    // The rule stated as a property rather than as two separate expectations: whatever the
    // grouping decides, `count` and the list's `total` must be the same number.
    const database = freshDatabase('addresses-agrees-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T11:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
    })
    insertMail(database, {
      id: 'm3',
      receivedAt: '2026-11-16T12:00:00.000Z',
      addresses: [{ address: 'a@inbox.test' }],
      deletedAt: '2026-11-16T12:30:00.000Z',
    })
    database.prepare("UPDATE received_emails SET is_archived = 1 WHERE id = 'm1'").run()

    const [chip] = listAddresses(database)
    const list = listMail(database, { folder: 'inbox', address: 'a@inbox.test' })

    expect(chip?.count).toBe(list.total)
    expect(chip?.count).toBe(1)
  })

  it('ignores an address whose every mail was deleted', async () => {
    const database = freshDatabase('addresses-all-deleted-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'gone@inbox.test' }],
      deletedAt: '2026-11-16T11:00:00.000Z',
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'live@inbox.test' }],
    })

    expect(listAddresses(database).map((entry) => entry.address)).toEqual(['live@inbox.test'])
  })

  it('returns an empty list for an empty archive', async () => {
    expect(listAddresses(freshDatabase('addresses-empty-'))).toEqual([])
  })
})

describe('address ordering', () => {
  it('puts the most recent arrival first', async () => {
    const database = freshDatabase('addresses-order-')
    const order = [
      { address: 'old@inbox.test', at: '2026-11-01T10:00:00.000Z' },
      { address: 'new@inbox.test', at: '2026-11-16T10:00:00.000Z' },
      { address: 'mid@inbox.test', at: '2026-11-10T10:00:00.000Z' },
    ]
    for (const [index, entry] of order.entries()) {
      insertMail(database, {
        id: `m${String(index)}`,
        receivedAt: entry.at,
        addresses: [{ address: entry.address }],
      })
    }

    expect(listAddresses(database).map((entry) => entry.address)).toEqual([
      'new@inbox.test',
      'mid@inbox.test',
      'old@inbox.test',
    ])
  })

  it('breaks a same-timestamp tie deterministically', async () => {
    const database = freshDatabase('addresses-order-tie-')
    for (const [index, address] of ['z@inbox.test', 'a@inbox.test'].entries()) {
      insertMail(database, {
        id: `m${String(index)}`,
        receivedAt: '2026-11-16T10:00:00.000Z',
        addresses: [{ address }],
      })
    }

    // Without the address term the order would be whatever the scan produced, so the list
    // would reshuffle between two identical renders.
    expect(listAddresses(database).map((entry) => entry.address)).toEqual([
      'a@inbox.test',
      'z@inbox.test',
    ])
  })
})

describe('address preferences (pin and hide)', () => {
  it('places pinned addresses first with later pins ranked higher, and supports unpinning', () => {
    const database = freshDatabase('addresses-pin-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T12:00:00.000Z',
      addresses: [{ address: 'newest@inbox.test' }],
    })
    insertMail(database, {
      id: 'm2',
      receivedAt: '2026-11-16T11:00:00.000Z',
      addresses: [{ address: 'first-pin@inbox.test' }],
    })
    insertMail(database, {
      id: 'm3',
      receivedAt: '2026-11-16T10:00:00.000Z',
      addresses: [{ address: 'second-pin@inbox.test' }],
    })

    setAddressPreference(database, { address: 'first-pin@inbox.test', pinned: true }, () => new Date('2026-12-01T10:00:00.000Z'))
    setAddressPreference(database, { address: 'second-pin@inbox.test', pinned: true }, () => new Date('2026-12-01T10:00:01.000Z'))

    const pinnedList = listAddresses(database)
    expect(pinnedList.map((entry) => entry.address)).toEqual([
      'second-pin@inbox.test',
      'first-pin@inbox.test',
      'newest@inbox.test',
    ])
    expect(pinnedList[0]?.pinnedAt).toBe('2026-12-01T10:00:01.000Z')
    expect(pinnedList[1]?.pinnedAt).toBe('2026-12-01T10:00:00.000Z')
    expect(pinnedList[2]?.pinnedAt).toBeUndefined()

    setAddressPreference(database, { address: 'second-pin@inbox.test', pinned: false })
    expect(listAddresses(database).map((entry) => entry.address)).toEqual([
      'first-pin@inbox.test',
      'newest@inbox.test',
      'second-pin@inbox.test',
    ])
  })

  it('persists hidden flag and removes default preference row when restored', () => {
    const database = freshDatabase('addresses-hide-')
    insertMail(database, {
      id: 'm1',
      receivedAt: '2026-11-16T12:00:00.000Z',
      addresses: [{ address: 'hidden@inbox.test' }],
    })

    setAddressPreference(database, { address: 'hidden@inbox.test', hidden: true })
    expect(listAddresses(database)[0]?.hidden).toBe(true)

    setAddressPreference(database, { address: 'hidden@inbox.test', hidden: false })
    expect(listAddresses(database)[0]?.hidden).toBeUndefined()
  })
})
