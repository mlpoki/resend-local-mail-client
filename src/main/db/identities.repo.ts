import { randomUUID } from 'node:crypto'
import { AppErrorException } from '../../shared/errors'
import type { MailDatabase } from './index'
import type { DomainStatus } from '../../shared/schemas/domain-types'
import { DOMAIN_STATUSES } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'

/**
 * `sender_identities` access (`docs/v1-scope.md` §4).
 *
 * Like `domains.repo.ts`, this module knows the table and nothing about Electron,
 * the provider or the IPC envelope, so every rule below is unit-testable and the
 * same rules cannot be re-implemented differently by a second caller.
 *
 * Four decisions live here rather than in the service:
 *
 *  1. **`email_address` is stored lower-cased.** The column is `UNIQUE`, and SQLite's
 *     UNIQUE is case-sensitive, so without normalisation `Hello@example.com` and
 *     `hello@example.com` are two identities for one mailbox — and `reply.prepare`'s
 *     first fallback ("地址 == 原信命中的收件地址") would then depend on which spelling
 *     happened to be registered. The domain side already normalises this way
 *     (`normaliseDomainName`), for the same reason.
 *  2. **At most one default is enforced in SQL, in one transaction.** Written as
 *     "clear every other row's flag, then set this one" rather than
 *     "clear the previous default" — the second form is only correct while the
 *     invariant already holds, and a half-applied earlier write is exactly the case
 *     that must heal rather than compound.
 *  3. **The read joins `domains`.** `can_send` and the domain status are the only
 *     source of "may this be used as From" (`技术设计案` §6.2), and §4 has no column
 *     for a copy of them. Joining makes the answer impossible to go stale.
 *  4. **`created_at` is written, never updated.** §4 has no `updated_at`, so an edit
 *     keeps the original stamp rather than silently inventing a second one.
 */

/** The `SELECT` used by every read, so the joined shape has exactly one definition. */
const SELECT_IDENTITY = `
  SELECT
    si.id,
    si.domain_id,
    si.email_address,
    si.display_name,
    si.reply_to,
    si.is_default,
    si.created_at,
    d.domain_name,
    d.status AS domain_status,
    d.can_send
  FROM sender_identities AS si
  JOIN domains AS d ON d.id = si.domain_id
`

/**
 * `id` ascending as the tie-break: `created_at` can repeat (one test clock, and a
 * real second of two clicks), and an unstable order would make the list jump
 * between reads.
 *
 * The ordering is the page's: default first (it is the implied choice in the From
 * picker), then usable-before-unusable, then alphabetical.
 *
 * "Usable" is spelled with the same two conditions as {@link toIdentity}'s
 * `usableForFrom` — `can_send` **and** `status = 'verified'` — rather than with
 * `can_send` alone. A domain whose sending capability is on but whose DNS is still
 * pending has `can_send = 1` and still cannot send, so ordering by the flag would
 * put an unusable identity above a usable one. The two spellings have to agree, or
 * the list would look sorted by one rule and be badged by another.
 */
const ORDER_IDENTITIES = `
  ORDER BY si.is_default DESC,
           (CASE WHEN d.can_send = 1 AND d.status = 'verified' THEN 1 ELSE 0 END) DESC,
           si.email_address ASC,
           si.id ASC
`

interface IdentityRow {
  id: string
  domain_id: string
  email_address: string
  display_name: string | null
  reply_to: string | null
  is_default: number
  created_at: string
  domain_name: string
  domain_status: string
  can_send: number
}

/**
 * Reads a joined status back.
 *
 * The column stores the internal enum (§4's CHECK allows only those six values),
 * so this validates rather than re-maps — the same distinction
 * `domains.repo.ts#readStatus` documents: feeding `pending_dns` through
 * `mapDomainStatus` would translate it to `unknown` and lose the state.
 */
function readDomainStatus(raw: string): DomainStatus {
  return (DOMAIN_STATUSES as readonly string[]).includes(raw) ? (raw as DomainStatus) : 'unknown'
}

function toIdentity(row: IdentityRow): SenderIdentity {
  const canSend = row.can_send === 1
  const domainStatus = readDomainStatus(row.domain_status)
  return {
    id: row.id,
    domainId: row.domain_id,
    emailAddress: row.email_address,
    displayName: row.display_name,
    replyTo: row.reply_to,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    domainName: row.domain_name,
    domainStatus,
    canSend,
    // `技术设计案` §6.2: available only when the domain is verified *and* may send.
    usableForFrom: canSend && domainStatus === 'verified',
  }
}

/** Normalises an address for storage and comparison. */
export function normaliseAddress(raw: string): string {
  return raw.trim().toLowerCase()
}

export interface IdentityRowInsert {
  emailAddress: string
  domainId: string
  displayName: string | null
  replyTo: string | null
  isDefault: boolean
}

/**
 * The changes `update` may apply. `undefined` is "leave alone"; `null` clears.
 *
 * Kept as three explicit flags rather than a struct with optional fields, because
 * the repository has to build a `SET` clause: a field that is absent must not
 * appear in the SQL at all, or `COALESCE` would be asked to express a distinction
 * it cannot (`null` is a real value here, not a sentinel).
 */
export interface IdentityUpdatePatch {
  displayName?: { value: string | null }
  replyTo?: { value: string | null }
}

export interface IdentityRepositoryOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
  /** Injected for the same reason. */
  newId?: () => string
}

export interface IdentityRepository {
  list(): SenderIdentity[]
  findById(id: string): SenderIdentity | null
  findByAddress(emailAddress: string): SenderIdentity | null
  insert(input: IdentityRowInsert): SenderIdentity
  /** Applies the patch. Changing which row is default is `setDefault`'s job. */
  update(id: string, patch: IdentityUpdatePatch): SenderIdentity
  /** Clears every other default and sets this one; returns the reordered list. */
  setDefault(id: string): SenderIdentity[]
  /** Removes one identity in a transaction and returns the remaining sorted list. */
  remove(id: string): SenderIdentity[]
}

export function createIdentityRepository(options: IdentityRepositoryOptions): IdentityRepository {
  const { database } = options
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())

  function readById(id: string): SenderIdentity | null {
    const row = database.prepare(`${SELECT_IDENTITY} WHERE si.id = ?`).get(id) as
      | IdentityRow
      | undefined
    return row === undefined ? null : toIdentity(row)
  }

  /** Clears the default flag on every row except `keepId` (or every row). */
  function clearDefaults(keepId: string | null): void {
    if (keepId === null) {
      database.prepare('UPDATE sender_identities SET is_default = 0 WHERE is_default = 1').run()
      return
    }
    database
      .prepare('UPDATE sender_identities SET is_default = 0 WHERE is_default = 1 AND id <> ?')
      .run(keepId)
  }

  const insertStatement = database.prepare(
    `INSERT INTO sender_identities
       (id, domain_id, email_address, display_name, reply_to, is_default, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )

  const repo: IdentityRepository = {
    list() {
      return (database.prepare(`${SELECT_IDENTITY} ${ORDER_IDENTITIES}`).all() as IdentityRow[]).map(
        toIdentity,
      )
    },

    findById(id) {
      return readById(id)
    },

    findByAddress(emailAddress) {
      const row = database
        .prepare(`${SELECT_IDENTITY} WHERE si.email_address = ?`)
        .get(normaliseAddress(emailAddress)) as IdentityRow | undefined
      return row === undefined ? null : toIdentity(row)
    },

    insert(input) {
      const address = normaliseAddress(input.emailAddress)
      const id = newId()

      const write = database.transaction(() => {
        if (input.isDefault) clearDefaults(null)
        insertStatement.run(
          id,
          input.domainId,
          address,
          input.displayName,
          input.replyTo,
          input.isDefault ? 1 : 0,
          now().toISOString(),
        )
      })

      try {
        write()
      } catch (error) {
        // The UNIQUE index on `email_address` is the mechanism, not merely a
        // backstop: the service checks first for a message that names the address,
        // and this catches the race between that check and the insert.
        if (isUniqueConstraint(error, 'sender_identities.email_address')) {
          throw new AppErrorException(
            'INVALID_ARGUMENT',
            `这个地址已经有发件身份了：${address}。同一个地址只能登记一次。`,
          )
        }
        throw error
      }

      const stored = readById(id)
      if (stored === null) throw new Error('the identity row vanished after insert')
      return stored
    },

    update(id, patch) {
      const assignments: string[] = []
      const values: (string | null)[] = []

      if (patch.displayName !== undefined) {
        assignments.push('display_name = ?')
        values.push(patch.displayName.value)
      }
      if (patch.replyTo !== undefined) {
        assignments.push('reply_to = ?')
        values.push(patch.replyTo.value)
      }

      const before = readById(id)
      if (before === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '这个发件身份不在本地列表里，请刷新后重试')
      }

      // An absent `SET` clause is a syntax error, not a no-op. The service refuses a
      // patch with nothing in it, so this is a guard against a future caller, not a
      // reachable path today — and it returns the row rather than pretending to write.
      if (assignments.length === 0) return before

      database
        .prepare(`UPDATE sender_identities SET ${assignments.join(', ')} WHERE id = ?`)
        .run(...values, id)

      const stored = readById(id)
      if (stored === null) throw new Error('the identity row vanished after update')
      return stored
    },

    setDefault(id) {
      if (readById(id) === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '这个发件身份不在本地列表里，请刷新后重试')
      }
      database.transaction(() => {
        clearDefaults(id)
        database.prepare('UPDATE sender_identities SET is_default = 1 WHERE id = ?').run(id)
      })()
      return repo.list()
    },

    remove(id) {
      database.transaction(() => {
        if (readById(id) === null) {
          throw new AppErrorException('INVALID_ARGUMENT', '这个发件身份不在本地列表里，请刷新后重试')
        }
        database.prepare('DELETE FROM sender_identities WHERE id = ?').run(id)
      })()
      return repo.list()
    },
  }

  return repo
}

/**
 * Whether an error from better-sqlite3 is the UNIQUE violation on one column.
 *
 * Matched on both the code and the column name: `SQLITE_CONSTRAINT_UNIQUE` is also
 * what a future second unique column would raise, and treating that as "this
 * address is taken" would name the wrong thing.
 */
function isUniqueConstraint(error: unknown, column: string): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'SQLITE_CONSTRAINT_UNIQUE' && error.message.includes(column)
}
