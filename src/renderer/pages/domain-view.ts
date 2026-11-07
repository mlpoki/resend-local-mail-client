import type { Domain, DomainRecord, DomainStatus } from '../../shared/schemas/domain-types'

/**
 * The decisions the domain page makes, kept out of the component.
 *
 * Every function here answers "what does the user get told", which is exactly
 * what A-10 constrains. Living outside the `.vue` file means they are unit
 * tested without a DOM, and the component stays a rendering of these answers.
 *
 * The inviolable rule runs through the whole module: **no DNS value is ever
 * produced here**. Every value shown comes from `Domain.records`, which is
 * Resend's own snapshot. When the snapshot has nothing, the page explains why
 * instead of filling the gap.
 */

export type StatusTone = 'ok' | 'waiting' | 'danger' | 'muted'

/**
 * Labels for the six internal statuses.
 *
 * `rawStatus` is shown separately (Resend's own words), so these are deliberately
 * plain: they describe what the app will do with the domain, not what Resend
 * called it.
 */
const STATUS_LABELS: Record<DomainStatus, string> = {
  not_configured: '等待添加 DNS',
  pending_dns: '等待 DNS 生效',
  verifying: '验证中',
  verified: '已验证',
  failed: '验证失败',
  unknown: '状态未知',
}

const STATUS_TONES: Record<DomainStatus, StatusTone> = {
  not_configured: 'waiting',
  pending_dns: 'waiting',
  verifying: 'waiting',
  verified: 'ok',
  failed: 'danger',
  // Unknown is not a failure. Colouring it red would blame the user for a status
  // this build simply does not recognise yet.
  unknown: 'muted',
}

export function statusTone(status: DomainStatus): StatusTone {
  return STATUS_TONES[status]
}

/**
 * The status label for the badge.
 *
 * Resend's own words are shown separately, next to the raw status value in the
 * row's meta line (`rawStatus`), and a failed *verification* shows the API's
 * message from the store — never a paraphrase, because a wrong explanation sends
 * the user to fix the wrong record (A-10).
 */
export function describeStatus(status: DomainStatus): string {
  return STATUS_LABELS[status]
}

/**
 * Display names for the record kinds Resend uses.
 *
 * Only a display mapping: the raw `record` value still travels in the row, and an
 * unrecognised kind is shown as-is rather than hidden or renamed.
 */
const RECORD_KIND_LABELS: Record<string, string> = {
  Receiving: '收件 MX',
  DKIM: 'DKIM',
  SPF: 'SPF',
  Tracking: '打开/点击追踪',
  TrackingCAA: '追踪 CAA',
}

export function describeRecordKind(kind: string): string {
  return RECORD_KIND_LABELS[kind] ?? kind
}

/** One rendered DNS row: every value straight from the snapshot. */
export interface RecordRow {
  key: string
  kind: string
  type: string
  name: string
  value: string
  priority: string
  ttl: string
  status: string
  rawStatus: string | null
}

const EMPTY_CELL = '—'

function toRow(record: DomainRecord, index: number): RecordRow {
  return {
    key: `${record.record}:${record.type}:${record.name}:${String(index)}`,
    kind: describeRecordKind(record.record),
    type: record.type,
    name: record.name,
    value: record.value,
    priority: record.priority === null ? EMPTY_CELL : String(record.priority),
    ttl: record.ttl === null || record.ttl.length === 0 ? EMPTY_CELL : record.ttl,
    status: record.status,
    rawStatus: record.rawStatus,
  }
}

/**
 * Rows for the DNS table.
 *
 * `records: null` means the response that produced this domain carried no record
 * data (a list refresh); `[]` means Resend reported no records. Both render as no
 * rows — the difference matters to the store, which keeps the old snapshot, not
 * to the table.
 */
export function recordRowsOf(domain: Domain): RecordRow[] {
  return (domain.records ?? []).map(toRow)
}

/** Copy shown when a verified domain still cannot receive mail. */
export interface ReceivingNotice {
  text: string
}

/**
 * Whether the page must explain that receiving is off for this domain.
 *
 * Measured 2026-11-07 (`docs/spikes/domain-records.md`): with
 * `capabilities.receiving = 'disabled'` Resend does not return the Receiving MX
 * at all, and disabling it again removes the record. So this is not "the DNS
 * table is empty" — it is "there is nothing to show until the capability is on".
 */
export function needsReceivingAction(domain: Domain): boolean {
  return !domain.canReceive
}

/**
 * The explanation for a domain that cannot receive.
 *
 * It names the capability, says where to turn it on, and says that the MX record
 * appears afterwards. It deliberately does not print a host name: the app was
 * never given one, and `技术设计案` §3.3 forbids assuming a fixed MX target.
 */
export function receivingNotice(domain: Domain): ReceivingNotice | null {
  if (!needsReceivingAction(domain)) return null
  return {
    text:
      `这个域名还没开启收件（Receiving）。到 Resend 控制台的 Domains，把 ${domain.name} 的 Receiving 打开，` +
      '开启后这里会出现需要的 MX 记录；在那之前 Resend 不会下发这条记录，所以这里不显示主机名。' +
      '来信只会进这个域名，不会进 Resend 的 Inbox。',
  }
}

/** The actions the page offers. Only two are risky enough to need a gate. */
export type DomainAction = 'create' | 'verify' | 'delete'

/**
 * Whether an action needs a second confirmation before it runs.
 *
 * `技术设计案` §10.2: "高风险按钮必须二次确认", and §15.6 names 删除域名 as the
 * example. Verification is idempotent (measured: calling it repeatedly while DNS
 * propagates is safe), so gating it would train the user to click through the
 * dialog that actually matters.
 *
 * Only `delete` is gated today. The rule is written as a predicate rather than
 * inlined at the callsite so adding a risky action later is a change here, not a
 * second `if` in the component.
 */
export function isDeleteConfirmationRequired(action: DomainAction): boolean {
  return action === 'delete'
}

/** The exact words the confirmation dialog shows, so the risk is named. */
export function deleteConfirmationText(domain: Domain): string {
  return (
    `删除 ${domain.name} 会让这个域名下的发件身份无法使用，并停止接收新邮件。` +
    '本地的历史邮件不会删除。确定要继续吗？'
  )
}
