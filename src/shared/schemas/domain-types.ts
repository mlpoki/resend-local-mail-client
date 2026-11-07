/**
 * The domain contract shared by the main process, the preload bridge and the
 * renderer (`docs/v1-scope.md` §5 lists `Domain[]` / `Domain` as channel output).
 *
 * Two shapes matter here and they are deliberately separate:
 *
 *  - {@link DomainRecord} is a *verbatim* copy of what Resend returned for one
 *    DNS record. The page renders these values and never invents any
 *    (`Resend Local Mail Client 技术设计案.md` §3.3: 不得将 DNS 记录值写死在代码中).
 *  - {@link Domain} is the local mirror: the internal status enum, the two
 *    capability flags, and `records`, which may be `null` when the call that
 *    produced it does not carry DNS data (`domains.list` does not).
 *
 * The enums live here rather than in `main/core` because both processes switch
 * on them; the *mapping* from Resend's raw strings stays in the main process
 * (`src/main/core/domain-status.ts`), since only it talks to the API.
 */

/** The six internal states from `docs/v1-scope.md` §4, in display order. */
export const DOMAIN_STATUSES = [
  'not_configured',
  'pending_dns',
  'verifying',
  'verified',
  'failed',
  'unknown',
] as const

export type DomainStatus = (typeof DOMAIN_STATUSES)[number]

/**
 * Per-record state. Stored verbatim: unlike the domain status there is no
 * behavioural branching on it, only rendering, so translating would lose
 * information for nothing. `unknown` covers a value outside the observed set.
 */
export const RECORD_STATUSES = [
  'not_started',
  'pending',
  'verified',
  'failed',
  'temporary_failure',
  'unknown',
] as const

export type RecordStatus = (typeof RECORD_STATUSES)[number]

/** One DNS record as Resend returned it. Values are shown verbatim. */
export interface DomainRecord {
  /** Resend's own record kind: `SPF`, `DKIM`, `Receiving`, `Tracking`, `TrackingCAA`. */
  record: string
  /** DNS type: `MX`, `TXT`, `CNAME`, `CAA`. */
  type: string
  name: string
  value: string
  ttl: string | null
  priority: number | null
  status: RecordStatus
  /** Raw status string, kept so the page can show Resend's own words. */
  rawStatus: string | null
  routingPolicy: string | null
}

/** One domain, as the renderer sees it. */
export interface Domain {
  /** Local row id; `domain.verify` takes this. */
  id: string
  resendDomainId: string
  name: string
  status: DomainStatus
  /** Raw Resend status, for the "Resend 原文" detail line. */
  rawStatus: string | null
  region: string | null
  createdAt: string | null
  canSend: boolean
  canReceive: boolean
  /**
   * The DNS snapshot for this domain.
   *
   * `null` means "this call did not carry DNS records" — `domains.list` returns
   * no records, so a list refresh must not erase a snapshot captured earlier.
   * `[]` means Resend actually reported no records.
   */
  records: DomainRecord[] | null
  /** ISO timestamp of the last time this row was refreshed or verified. */
  lastCheckedAt: string | null
}
