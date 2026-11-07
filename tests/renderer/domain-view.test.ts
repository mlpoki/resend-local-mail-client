import { describe, expect, it } from 'vitest'
import {
  deleteConfirmationText,
  describeRecordKind,
  describeStatus,
  isDeleteConfirmationRequired,
  needsReceivingAction,
  receivingNotice,
  recordRowsOf,
  statusTone,
} from '../../src/renderer/pages/domain-view'
import type { Domain, DomainRecord } from '../../src/shared/schemas/domain-types'

/**
 * The domain page's decisions, kept out of the component so they can be tested.
 *
 * These are the rules that A-10 spells out, and every one of them is a statement
 * about what the user is told:
 *
 *  - receiving disabled must read as "you need to turn this on in Resend", never
 *    as "暂无来信";
 *  - a rejected verification shows Resend's own words;
 *  - a high-risk action needs a second confirmation;
 *  - no DNS value is ever invented — the page renders what the snapshot holds.
 */
function record(overrides: Partial<DomainRecord> = {}): DomainRecord {
  return {
    record: 'Receiving',
    type: 'MX',
    name: 'ml',
    value: 'receive-apne1.forge.rmta.net',
    ttl: 'Auto',
    priority: 10,
    status: 'verified',
    rawStatus: 'verified',
    routingPolicy: null,
    ...overrides,
  }
}

function domain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'local-1',
    resendDomainId: 'rd-1',
    name: 'ml.example.test',
    status: 'verified',
    rawStatus: 'verified',
    region: 'ap-northeast-1',
    createdAt: '2026-11-06 04:10:53.464522+00',
    canSend: true,
    canReceive: true,
    records: [record()],
    lastCheckedAt: '2026-11-07T12:00:00.000Z',
    ...overrides,
  }
}

describe('status presentation', () => {
  it('gives every internal status its own label', () => {
    const labels = [
      describeStatus('not_configured'),
      describeStatus('pending_dns'),
      describeStatus('verifying'),
      describeStatus('verified'),
      describeStatus('failed'),
      describeStatus('unknown'),
    ]
    expect(new Set(labels).size).toBe(6)
    for (const label of labels) expect(label.length).toBeGreaterThan(0)
  })

  it('maps statuses onto a small tone set for colouring', () => {
    expect(statusTone('verified')).toBe('ok')
    expect(statusTone('failed')).toBe('danger')
    // Unknown is not a failure: calling it one would blame the user for a status
    // this build simply does not recognise.
    expect(statusTone('unknown')).toBe('muted')
    expect(statusTone('pending_dns')).toBe('waiting')
    expect(statusTone('verifying')).toBe('waiting')
    expect(statusTone('not_configured')).toBe('waiting')
  })

  it('names a record kind for display without changing its value', () => {
    // The raw kind still travels; these are display-only labels.
    expect(describeRecordKind('Receiving')).toBe('收件 MX')
    expect(describeRecordKind('DKIM')).toBe('DKIM')
    expect(describeRecordKind('SPF')).toBe('SPF')
    expect(describeRecordKind('SomethingNew')).toBe('SomethingNew')
  })
})

describe('record rows', () => {
  it('lists every field the user must copy into their DNS provider', () => {
    const [row] = recordRowsOf(domain())
    expect(row).toMatchObject({
      kind: '收件 MX',
      type: 'MX',
      name: 'ml',
      value: 'receive-apne1.forge.rmta.net',
      priority: '10',
    })
  })

  it('shows an empty priority for record types that have none', () => {
    const [row] = recordRowsOf(domain({ records: [record({ record: 'DKIM', type: 'TXT', priority: null })] }))
    expect(row?.priority).toBe('—')
  })

  it('keeps TTL when Resend sent one and shows a dash when it did not', () => {
    expect(recordRowsOf(domain({ records: [record({ ttl: 'Auto' })] }))[0]?.ttl).toBe('Auto')
    expect(recordRowsOf(domain({ records: [record({ ttl: null })] }))[0]?.ttl).toBe('—')
  })

  it('renders no rows when the snapshot is absent', () => {
    // `null` means "this refresh carried no records", and inventing rows would be
    // exactly the hardcoding A-10 forbids.
    expect(recordRowsOf(domain({ records: null }))).toEqual([])
  })

  it('renders nothing for a domain Resend reported as record-less', () => {
    expect(recordRowsOf(domain({ records: [] }))).toEqual([])
  })

  it('passes the record values through verbatim, including odd ones', () => {
    const odd = 'v=spf1 include:_spf.example.test ~all'
    const [row] = recordRowsOf(domain({ records: [record({ value: odd })] }))
    expect(row?.value).toBe(odd)
  })
})

describe('receiving capability notice', () => {
  it('flags a verified domain whose receiving is disabled', () => {
    // Measured 2026-11-07: with receiving off Resend returns no Receiving MX at
    // all, so the page cannot print a host it was never given.
    const notice = needsReceivingAction(domain({ canReceive: false }))
    expect(notice).toBe(true)
  })

  it('does not flag a domain that can receive', () => {
    expect(needsReceivingAction(domain({ canReceive: true }))).toBe(false)
  })

  it('says the MX appears once receiving is switched on, and points at Resend', () => {
    const notice = receivingNotice(domain({ canReceive: false }))
    expect(notice).not.toBeNull()
    // The two things the user needs: where to switch it on, and why the record
    // is missing.
    expect(notice?.text).toContain('Resend')
    expect(notice?.text).toContain('Receiving')
    expect(notice?.text).toContain('MX')
    // Never claim there is simply no mail.
    expect(notice?.text).not.toContain('暂无来信')
  })

  it('says nothing for a working channel', () => {
    expect(receivingNotice(domain({ canReceive: true }))).toBeNull()
  })
})

describe('high-risk confirmation', () => {
  it('requires a second confirmation for a destructive action', () => {
    expect(isDeleteConfirmationRequired('delete')).toBe(true)
  })

  it('does not require one for a reversible action', () => {
    // Verifying is idempotent (measured: repeated calls are safe), so asking
    // twice would train the user to click through the important dialog.
    expect(isDeleteConfirmationRequired('verify')).toBe(false)
    expect(isDeleteConfirmationRequired('create')).toBe(false)
  })

  it('names the consequence in the confirmation, not just the word "delete"', () => {
    const text = deleteConfirmationText(domain())
    // The user has to know what they are agreeing to: sending identities stop
    // working, new mail stops arriving, local history stays.
    expect(text).toContain('ml.example.test')
    expect(text).toContain('历史邮件')
  })
})

describe('status labels', () => {
  it('labels a failure without inventing a reason', () => {
    // Resend's own words come from the store's error, shown next to the row; the
    // badge must not claim a cause of its own.
    expect(describeStatus('failed')).toBe('验证失败')
  })

  it('does not present an unknown status as a failure', () => {
    const label = describeStatus('unknown')
    expect(label).not.toContain('失败')
    expect(label.length).toBeGreaterThan(0)
  })
})
