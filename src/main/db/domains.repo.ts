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
  list(): Domain[]
  findById(id: string): Domain | null
  findByResendId(resendDomainId: string): Domain | null
  /**
   * The raw Resend status recorded for a domain, or `null` when this process has
   * not seen one for it yet.
   */
  rawStatusOf(resendDomainId: string): string | null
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
    // Filled in by the repository from its own bookkeeping; the schema has no
    // column for the raw string.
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
   * The raw Resend status and region per Resend domain id.
   *
   * `docs/v1-scope.md` §4 gives `domains` a single `status` column holding the
   * mapped enum, but A-10 requires the page to show **Resend's own words** when
   * verification fails, and the region is shown next to the domain. Neither has a
   * column, and adding one would mean a migration for two display strings.
   *
   * So they are carried in memory: written on every upsert, read only for
   * display. After a restart they are absent, which the page treats as "no detail
   * captured yet" rather than inventing a reason. That is an honest gap, and it
   * closes on the next refresh.
   */
  const rawStatuses = new Map<string, string>()
  const regions = new Map<string, string | null>()

  function decorate(domain: Domain): Domain {
    const raw = rawStatuses.get(domain.resendDomainId)
    return {
      ...domain,
      rawStatus: raw === undefined ? null : raw,
      region: regions.get(domain.resendDomainId) ?? null,
    }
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
        rawStatuses.set(providerDomain.resendDomainId, providerDomain.status)
        regions.set(providerDomain.resendDomainId, providerDomain.region)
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
      rawStatuses.set(providerDomain.resendDomainId, providerDomain.status)
      regions.set(providerDomain.resendDomainId, providerDomain.region)
      const updated = readRowByResendId(providerDomain.resendDomainId)
      if (updated === undefined) throw new Error('the domain row vanished after update')
      return decorate(toDomain(updated))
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

    rawStatusOf(resendDomainId) {
      return rawStatuses.get(resendDomainId) ?? null
    },
  }
}
