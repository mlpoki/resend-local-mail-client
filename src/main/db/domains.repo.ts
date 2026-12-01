import { randomUUID } from 'node:crypto'
import type { MailDatabase } from './index'
import { DOMAIN_STATUSES, mapDomainStatus, purposeOf, type DomainStatus } from '../core/domain-status'
import type { ProviderDomain } from '../resend/provider'
import type { Domain, DomainRecord } from '../../shared/schemas/domain-types'

/**
 * `domains` table access (`docs/v1-scope.md` §4).
 *
 * The repository is the only thing that knows how a provider response becomes a
 * row, and it deliberately does not import `electron` or the SDK: it takes a
 * database and provider-shaped objects, so every rule below is unit-testable.
 *
 * Two decisions live here rather than in the page:
 *
 *  1. **`dns_snapshot` is only replaced by a response that carries records.**
 *     `domains.list` returns none, so a refresh built on it would otherwise wipe
 *     the DNS table the user is reading. `null` means "this response had no
 *     record data"; `[]` means "Resend says there are no records".
 *  2. **`capabilities.*` is the only source of `can_send` / `can_receive`** (A-09),
 *     so no caller can pass a flag that disagrees with what the API said.
 */

export interface DomainRepositoryOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
  /** Injected for the same reason. */
  newId?: () => string
}

/** One `domains` row as SQLite returns it. */
interface DomainRow {
  id: string
  resend_domain_id: string
  domain_name: string
  purpose: string
  can_send: number
  can_receive: number
  status: string
  dns_snapshot: string | null
  last_checked_at: string | null
  created_at: string
  updated_at: string
}

export interface DomainRepository {
  /** Mirrors a provider response into the table; returns the stored domain. */
  upsert(domain: ProviderDomain): Domain
  /**
   * Mirrors a full account listing, then forgets display detail for domains that
   * are no longer in it.
   *
   * Separate from repeated `upsert` calls because only a *complete* listing can
   * say an id is gone; pruning on a single upsert would delete live entries.
   */
  reconcile(domains: readonly ProviderDomain[]): Domain[]
  list(): Domain[]
  findById(id: string): Domain | null
  findByResendId(resendDomainId: string): Domain | null
  findByName(domainName: string): Domain | null
}

/** Parses a snapshot column. A malformed value reads as "no data", never a crash. */
function parseSnapshot(raw: string | null): DomainRecord[] | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as DomainRecord[]) : null
  } catch {
    return null
  }
}

/**
 * Reads the `status` column back.
 *
 * The column stores the *internal* enum — the §4 CHECK constraint allows only
 * those six values — so this validates rather than re-maps. Feeding it through
 * `mapDomainStatus` again would translate `pending_dns` (not a Resend string)
 * into `unknown` and silently lose the state.
 */
function readStatus(raw: string): DomainStatus {
  return (DOMAIN_STATUSES as readonly string[]).includes(raw) ? (raw as DomainStatus) : 'unknown'
}

function toDomain(row: DomainRow): Domain {
  return {
    id: row.id,
    resendDomainId: row.resend_domain_id,
    name: row.domain_name,
    status: readStatus(row.status),
    // §4 fixes this table's columns, so there is nowhere to store Resend's raw
    // words or the region. They are filled in from the response that produced
    // this row (see `createDomainRepository`'s cache) and are absent after a
    // restart. A-10's "show Resend's own words" is satisfied by the *error*
    // message on a failed call, which comes from the live response and does not
    // depend on this.
    rawStatus: null,
    region: null,
    createdAt: row.created_at,
    canSend: row.can_send === 1,
    canReceive: row.can_receive === 1,
    records: parseSnapshot(row.dns_snapshot),
    lastCheckedAt: row.last_checked_at,
  }
}

export function createDomainRepository(options: DomainRepositoryOptions): DomainRepository {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())
  const database = options.database

  /**
   * The last raw status and region seen per Resend domain id.
   *
   * `docs/v1-scope.md` §4 fixes `domains`' columns, and A-06/ticket 03 assert that
   * list exactly — so there is no column for these two display strings. They are
   * cached in memory for the life of the process, refreshed on every upsert.
   *
   * What this cache is *not*: durable. After a restart a row shows no raw status
   * and no region until the next successful call. That limitation is preferred
   * over widening a schema the repo has pinned, and it does not weaken A-10's
   * requirement, because a failed verify shows Resend's message from the live
   * response (`DomainService`/`verifyError`), not from this cache.
   *
   * **Boundedness.** The map has one entry per Resend domain id, and the set of
   * ids is whatever the account holds — a handful, in practice. Pruning is done by
   * `upsert`-time reconciliation (see `pruneToAccount`), because `upsert` is what
   * production actually calls: `DomainService.list()` refreshes row by row through
   * it and never calls `repository.list()`, so pruning there would be dead code.
   */
  const lastSeen = new Map<string, { status: string; region: string | null }>()

  function decorate(domain: Domain): Domain {
    const seen = lastSeen.get(domain.resendDomainId)
    return {
      ...domain,
      rawStatus: seen === undefined ? null : seen.status,
      region: seen === undefined ? null : seen.region,
    }
  }

  /**
   * Drops cache entries for domains the last full listing no longer contained.
   *
   * Called by `reconcile()`, not by `list()`: `list()` reads the database and is
   * never used by production, so putting the prune there made it a rule that could
   * not run. `reconcile` is what `DomainService.list()` calls once per refresh,
   * with the ids Resend just reported.
   */
  function pruneToAccount(liveIds: ReadonlySet<string>): void {
    for (const id of lastSeen.keys()) if (!liveIds.has(id)) lastSeen.delete(id)
  }

  function readRowByResendId(resendDomainId: string): DomainRow | undefined {
    return database
      .prepare('SELECT * FROM domains WHERE resend_domain_id = ?')
      .get(resendDomainId) as DomainRow | undefined
  }

  return {
    upsert(providerDomain) {
      const timestamp = now().toISOString()
      const canSend = providerDomain.canSend ? 1 : 0
      const canReceive = providerDomain.canReceive ? 1 : 0
      const status = mapDomainStatus(providerDomain.status)

      // `null` records mean "this response had no record data". Writing it would
      // erase the snapshot the page is reading, so the column keeps its old value
      // in that case; an explicit `[]` still replaces it.
      const snapshot =
        providerDomain.records === null ? null : JSON.stringify(providerDomain.records)

      const existing = readRowByResendId(providerDomain.resendDomainId)

      if (existing === undefined) {
        const id = newId()
        database
          .prepare(
            `INSERT INTO domains
               (id, resend_domain_id, domain_name, purpose, can_send, can_receive,
                status, dns_snapshot, last_checked_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            providerDomain.resendDomainId,
            providerDomain.name,
            purposeOf(providerDomain.canSend, providerDomain.canReceive),
            canSend,
            canReceive,
            status,
            snapshot,
            timestamp,
            timestamp,
            timestamp,
          )
        lastSeen.set(providerDomain.resendDomainId, {
          status: providerDomain.status,
          region: providerDomain.region,
        })
        const row = database.prepare('SELECT * FROM domains WHERE id = ?').get(id) as
          | DomainRow
          | undefined
        if (row === undefined) throw new Error('the domain row vanished after insert')
        return decorate(toDomain(row))
      }

      database
        .prepare(
          `UPDATE domains
              SET domain_name = ?, purpose = ?, can_send = ?, can_receive = ?,
                  status = ?, dns_snapshot = ?, last_checked_at = ?, updated_at = ?
            WHERE resend_domain_id = ?`,
        )
        .run(
          providerDomain.name,
          purposeOf(providerDomain.canSend, providerDomain.canReceive),
          canSend,
          canReceive,
          status,
          snapshot ?? existing.dns_snapshot,
          timestamp,
          timestamp,
          providerDomain.resendDomainId,
        )
      lastSeen.set(providerDomain.resendDomainId, {
        status: providerDomain.status,
        region: providerDomain.region,
      })
      const updated = readRowByResendId(providerDomain.resendDomainId)
      if (updated === undefined) throw new Error('the domain row vanished after update')
      return decorate(toDomain(updated))
    },

    reconcile(providerDomains) {
      const stored = providerDomains.map((domain) => this.upsert(domain))
      pruneToAccount(new Set(providerDomains.map((domain) => domain.resendDomainId)))
      return stored
    },

    list() {
      const rows = database
        .prepare('SELECT * FROM domains ORDER BY domain_name ASC')
        .all() as DomainRow[]
      return rows.map((row) => decorate(toDomain(row)))
    },

    findById(id) {
      const row = database.prepare('SELECT * FROM domains WHERE id = ?').get(id) as
        | DomainRow
        | undefined
      return row === undefined ? null : decorate(toDomain(row))
    },

    findByResendId(resendDomainId) {
      const row = readRowByResendId(resendDomainId)
      return row === undefined ? null : decorate(toDomain(row))
    },

    findByName(domainName) {
      // Resend's original capitalization is preserved by upsert.
      const row = database
        .prepare('SELECT * FROM domains WHERE domain_name = ? COLLATE NOCASE')
        .get(domainName.trim()) as DomainRow | undefined
      return row === undefined ? null : decorate(toDomain(row))
    },
  }
}
