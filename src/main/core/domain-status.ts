import {
  DOMAIN_STATUSES,
  RECORD_STATUSES,
  type DomainStatus,
  type RecordStatus,
} from '../../shared/schemas/domain-types'

/**
 * Resend status values → the internal enum the UI switches on.
 *
 * `docs/v1-scope.md` §4 constrains `domains.status` to six values, and
 * `Resend Local Mail Client 技术设计案.md` §3.3 says the internal status "不代表
 * Resend 官方返回的枚举值". This module is that translation and nothing else:
 * pure functions, so the mapping is testable without a database or a network.
 *
 * The raw strings are kept in the row alongside the mapping
 * (`Domain.rawStatus`): the page shows Resend's own words for the detail line,
 * and the internal enum only drives behaviour.
 */

export { DOMAIN_STATUSES, RECORD_STATUSES }
export type { DomainStatus, RecordStatus }

/**
 * Mapping measured 2026-11-07 (`docs/spikes/domain-records.md`):
 *
 * | Resend                | internal         | why |
 * |-----------------------|------------------|-----|
 * | `not_started`         | `not_configured` | created, no DNS added yet |
 * | `pending`             | `pending_dns`    | records exist, none verified |
 * | `partially_verified`  | `verifying`      | some records verified |
 * | `verified`            | `verified`       | usable |
 * | `failed`              | `failed`         | Resend reported a failure |
 * | `partially_failed`    | `failed`         | a subset failed; not usable |
 *
 * `partially_failed` folds into `failed` on purpose: both mean "not usable, and
 * Resend has a reason to show". Keeping them apart would give the UI a seventh
 * state with no distinct user-visible behaviour.
 */
const DOMAIN_STATUS_MAP: Readonly<Record<string, DomainStatus>> = {
  not_started: 'not_configured',
  pending: 'pending_dns',
  partially_verified: 'verifying',
  verified: 'verified',
  failed: 'failed',
  partially_failed: 'failed',
}

/**
 * Maps one raw status. An unrecognised value becomes `unknown` rather than a
 * best guess: Resend can add a status at any time, and guessing `verified` would
 * present an unusable sending domain as ready.
 */
export function mapDomainStatus(raw: string | null | undefined): DomainStatus {
  if (raw === null || raw === undefined) return 'unknown'
  return DOMAIN_STATUS_MAP[raw] ?? 'unknown'
}

const RECORD_STATUS_SET = new Set<string>(RECORD_STATUSES)

export function mapRecordStatus(raw: string | null | undefined): RecordStatus {
  if (raw === null || raw === undefined) return 'unknown'
  return RECORD_STATUS_SET.has(raw) ? (raw as RecordStatus) : 'unknown'
}

/**
 * Derives the `domains.purpose` column from the two capability flags.
 *
 * **This projection is lossy, and deliberately so.** §4 constrains `purpose` to
 * `('sending','receiving','both')` — three values for four states. A domain with
 * both capabilities disabled has no honest value available, and the column is
 * `NOT NULL`, so `'sending'` is the fallback: it is Resend's own intent for a new
 * domain, and the state is rare in practice (a create always enables sending,
 * measured 2026-11-07).
 *
 * Consequence for readers: `purpose` is a *summary*, never the source of truth.
 * Anything that needs to know whether a domain can actually send or receive must
 * read `can_send` / `can_receive`, which are mapped straight from
 * `capabilities.*` (A-09) and can express all four states.
 */
export function purposeOf(canSend: boolean, canReceive: boolean): 'sending' | 'receiving' | 'both' {
  if (canSend && canReceive) return 'both'
  if (canReceive) return 'receiving'
  return 'sending'
}
