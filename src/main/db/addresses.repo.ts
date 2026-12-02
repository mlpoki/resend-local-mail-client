import { AppErrorException } from '../../shared/errors'
import type { AddressSetPreferenceInput } from '../../shared/schemas/address'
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
  /** Lists every address that has mail in the inbox, pinned newest first, then newest arrival. */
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
  pinned_at: string | null
  is_hidden: number
}

interface PreferenceRow {
  address: string
  pinned_at: string | null
  is_hidden: number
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
         MAX(e.received_at) AS last_received_at,
         p.pinned_at AS pinned_at,
         COALESCE(p.is_hidden, 0) AS is_hidden
    FROM email_recipients r
    JOIN received_emails e ON e.id = r.email_id
    LEFT JOIN address_preferences p ON p.address = lower(r.address)
   WHERE e.deleted_at IS NULL
     AND e.is_archived = 0
     AND r.kind = 'to'
   GROUP BY lower(r.address)
   ORDER BY (p.pinned_at IS NOT NULL) DESC, p.pinned_at DESC, last_received_at DESC, address ASC
`

/**
 * Lists every address with mail, newest pinned first, then newest arrival first.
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
    ...(row.pinned_at !== null ? { pinnedAt: row.pinned_at } : {}),
    ...(row.is_hidden === 1 ? { hidden: true } : {}),
  }))
}

/**
 * Persists pin/hide preferences for a landing address.
 *
 * Multiple pins keep "后来者居上" ordering (`pinned_at DESC`): if `now` falls in the same
 * millisecond as an existing pin, we bump by 1ms so rapid sequential pins remain strictly ordered.
 */
export function setAddressPreference(
  database: MailDatabase,
  input: AddressSetPreferenceInput,
  now: () => Date = () => new Date(),
): void {
  const address = input.address.trim().toLowerCase()
  if (address.length === 0) {
    throw new AppErrorException('INVALID_ARGUMENT', 'Address cannot be empty')
  }
  if (input.pinned === undefined && input.hidden === undefined) {
    throw new AppErrorException('INVALID_ARGUMENT', 'At least one preference field is required')
  }

  try {
    database.transaction(() => {
      const existing = database
        .prepare('SELECT address, pinned_at, is_hidden FROM address_preferences WHERE address = ?')
        .get(address) as PreferenceRow | undefined

      const nowIso = now().toISOString()
      let nextPinnedAt = existing?.pinned_at ?? null
      if (input.pinned === true) {
        const maxRow = database
          .prepare('SELECT MAX(pinned_at) AS max_pinned FROM address_preferences')
          .get() as { max_pinned: string | null } | undefined
        const maxPinned = maxRow?.max_pinned ?? null
        if (maxPinned !== null && nowIso <= maxPinned) {
          nextPinnedAt = new Date(Date.parse(maxPinned) + 1).toISOString()
        } else {
          nextPinnedAt = nowIso
        }
      } else if (input.pinned === false) {
        nextPinnedAt = null
      }

      const nextHidden =
        input.hidden === undefined ? (existing?.is_hidden ?? 0) : input.hidden ? 1 : 0

      if (nextPinnedAt === null && nextHidden === 0) {
        database.prepare('DELETE FROM address_preferences WHERE address = ?').run(address)
      } else {
        database
          .prepare(
            `INSERT INTO address_preferences (address, pinned_at, is_hidden, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (address) DO UPDATE SET
               pinned_at = excluded.pinned_at,
               is_hidden = excluded.is_hidden,
               updated_at = excluded.updated_at`,
          )
          .run(address, nextPinnedAt, nextHidden, nowIso)
      }
    })()
  } catch (error) {
    if (error instanceof AppErrorException) throw error
    throw new AppErrorException('DATABASE_ERROR', 'Could not update address preference')
  }
}
