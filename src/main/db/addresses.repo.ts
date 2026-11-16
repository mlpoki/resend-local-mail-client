import type { AddressSummary } from '../../shared/schemas/mail-types'
import type { MailDatabase } from './index'

/**
 * `address.list` (B-09): the archive grouped by 收件地址.
 *
 * This is the query behind the address filter, and three of its details come straight from
 * measurements rather than from preference:
 *
 *  1. **Group on `email_recipients.address`, which is already lower-cased.** B-03's
 *     `normaliseRecipients` lower-cases on the way in, so this reads one spelling per
 *     address. `lower()` is still applied because a legacy or hand-edited row would
 *     otherwise split one address into two entries — and the split is silent.
 *  2. **Group on the landing address, which the ingest stores as `kind='to'`.**
 *     V-001 §2 measured that a catch-all mail's `to` header is whatever the *sender* wrote,
 *     while `received_for` is the real target; `mail.repo` writes `received_for` under `to`
 *     precisely so this query has one column to read. Including `cc` here would list every
 *     address a sender carbon-copied as a place the user receives mail.
 *  3. **Exclude deleted mail.** "Which addresses do I receive at" is a question about the
 *     live archive; counting trashed mail inflates the number and can make an address look
 *     fresher than it is.
 *
 * **The count must equal what clicking the chip shows.** That is the rule this file's first
 * draft broke: it counted every live mail including archived, while a chip click keeps
 * `folder: 'inbox'` — so an address with 5 mails (2 archived) showed a chip reading 5 next to
 * a list of 3. The count is now scoped to the same predicate the inbox uses
 * (`deleted_at IS NULL AND is_archived = 0`), which is the only set a chip can open in one
 * click.
 *
 * Archived mail at an address is not lost, and this is the tradeoff worth naming: the same
 * `address` filter applies in the 归档 tab, so one more click reaches it. Preferring
 * "每处数字都对得上" over "chip 里的数字更大" is deliberate — a count that disagrees with its
 * own list is the failure mode the whole comment exists to prevent, and a bigger number that
 * cannot be opened is worse than a smaller one that can.
 */
export interface AddressRepository {
  /** Lists every address that has mail in the inbox, newest arrival first. */
  list(): AddressSummary[]
}

/**
 * One entry of `address.list`. Re-exported from `shared/` rather than redeclared: the shape is
 * part of §5's contract, and two declarations of it are two things to keep in agreement.
 */
export type { AddressSummary }

interface AddressRow {
  address: string
  count: number
  last_received_at: string
}

/**
 * The grouping statement.
 *
 * `COUNT(DISTINCT r.email_id)` rather than `COUNT(*)`: a mail addressed to the same address
 * as both `to` and `cc` has two recipient rows, and counting rows would report two mails
 * where the filter lists one. That mismatch is visible — the address chip would say "12" and
 * the list behind it would hold 11.
 *
 * The predicate matches `folder: 'inbox'` in `mail.query.ts` (`deleted_at IS NULL AND
 * is_archived = 0`) on purpose: a chip opens exactly one list, so its number has to be that
 * list's length. Counting archived mail here made a chip read 5 over a list of 3.
 *
 * `MAX(e.received_at)` is the tie honest by construction: ISO-8601 UTC text sorts
 * lexicographically, which is the same property the `idx_received_at` keyset relies on.
 */
const ADDRESSES_SQL = `
  SELECT lower(r.address) AS address,
         COUNT(DISTINCT r.email_id) AS count,
         MAX(e.received_at) AS last_received_at
    FROM email_recipients r
    JOIN received_emails e ON e.id = r.email_id
   WHERE e.deleted_at IS NULL
     AND e.is_archived = 0
     AND r.kind = 'to'
   GROUP BY lower(r.address)
   ORDER BY last_received_at DESC, address ASC
`

/**
 * Lists every address with mail, newest arrival first.
 *
 * The trailing `address ASC` is the tiebreak, not decoration: two addresses can receive
 * mail in the same second, and without it the order would be whatever the scan produced —
 * so the filter chips would reshuffle between two identical renders.
 */
export function listAddresses(database: MailDatabase): AddressSummary[] {
  const rows = database.prepare(ADDRESSES_SQL).all() as AddressRow[]
  return rows.map((row) => ({
    address: row.address,
    count: row.count,
    lastReceivedAt: row.last_received_at,
  }))
}
