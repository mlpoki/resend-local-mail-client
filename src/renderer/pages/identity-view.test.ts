import { describe, expect, it } from 'vitest'
import type { Domain } from '../../shared/schemas/domain-types'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import {
  addressWarning,
  describeDomainStatus,
  domainOfAddress,
  editDirty,
  emptyStateText,
  identityBadge,
  isSelectableAsFrom,
  replyToLabel,
  senderLabel,
  unusableHint,
  unusableReason,
} from './identity-view'

/**
 * The identity page's decisions (C-02), without a DOM.
 *
 * These are the rules the page would otherwise only *demonstrate* through a rendered
 * component, and the two that matter most are easy to get wrong in a way that looks
 * right on screen:
 *
 *  - an unverified domain's identity must be **listed but not selectable** — not
 *    hidden, and not silently offered;
 *  - the reason must be specific, because "不可用" sends a user with a `pending_dns`
 *    domain to look for a setting that does not exist.
 */

function domain(overrides: Partial<Domain> = {}): Domain {
  return {
    id: 'd-1',
    resendDomainId: 'rd-1',
    name: 'example.com',
    status: 'verified',
    rawStatus: 'verified',
    region: null,
    createdAt: null,
    canSend: true,
    canReceive: true,
    records: null,
    lastCheckedAt: null,
    ...overrides,
  }
}

function identity(overrides: Partial<SenderIdentity> = {}): SenderIdentity {
  return {
    id: 'id-1',
    domainId: 'd-1',
    emailAddress: 'hello@example.com',
    displayName: null,
    replyTo: null,
    isDefault: false,
    createdAt: '2026-11-30T12:00:00.000Z',
    domainName: 'example.com',
    domainStatus: 'verified',
    canSend: true,
    usableForFrom: true,
    ...overrides,
  }
}

describe('selectability', () => {
  it('offers a verified, sendable identity', () => {
    const row = identity()
    expect(unusableReason(row)).toBeNull()
    expect(isSelectableAsFrom(row)).toBe(true)
  })

  it('refuses a pending domain and says it is waiting for DNS', () => {
    const row = identity({ domainStatus: 'pending_dns', usableForFrom: false })
    expect(unusableReason(row)).toBe('domain-unverified')
    expect(isSelectableAsFrom(row)).toBe(false)
    expect(unusableHint(row)).toContain('等待 DNS 生效')
  })

  it('refuses a verified domain with sending off, and says which switch', () => {
    const row = identity({ canSend: false, usableForFrom: false })
    expect(unusableReason(row)).toBe('domain-cannot-send')
    expect(unusableHint(row)).toContain('Sending')
  })

  it('distinguishes the two refusal reasons, because the fixes differ', () => {
    // Both are "不可用"; one is fixed by waiting, the other by a setting in Resend.
    const unverified = unusableHint(identity({ domainStatus: 'pending_dns', usableForFrom: false }))
    const noSend = unusableHint(identity({ canSend: false, usableForFrom: false }))
    expect(unverified).not.toBe(noSend)
  })

  it('trusts usableForFrom over a locally recomputed rule', () => {
    // The main process derived it from the joined domain row. A row that says
    // usable while its flags look unusable is a contradiction the page must not
    // "fix" on its own — the disagreement belongs to a test, not the UI.
    const contradictory = identity({ canSend: false, domainStatus: 'pending_dns', usableForFrom: true })
    expect(isSelectableAsFrom(contradictory)).toBe(true)
  })

  it('always explains a refused control, even for a contradictory row', () => {
    // The invariant: `!isSelectableAsFrom(row)` ⇒ `unusableHint(row) !== null`.
    // An earlier version returned null for this exact row (unusable by the flag, but
    // verified-and-sendable by the other fields), which rendered a disabled From
    // control with no reason — the only feedback being a control that refuses.
    const contradictory = identity({ canSend: true, domainStatus: 'verified', usableForFrom: false })

    expect(isSelectableAsFrom(contradictory)).toBe(false)
    expect(unusableReason(contradictory)).not.toBeNull()
    expect(unusableHint(contradictory)).not.toBeNull()
    // And the badge must describe the refusal rather than falling through.
    expect(identityBadge(contradictory).text).toContain('不可发信')
  })

  it('explains every refusal reason there is', () => {
    // Totality, stated as a loop so adding a reason without a hint fails here.
    const rows = [
      identity({ domainStatus: 'pending_dns', usableForFrom: false }),
      identity({ canSend: false, usableForFrom: false }),
      identity({ canSend: false, domainStatus: 'pending_dns', usableForFrom: false }),
    ]
    for (const row of rows) {
      expect(isSelectableAsFrom(row)).toBe(false)
      expect(unusableHint(row)).toBeTruthy()
    }
  })
})

describe('badges', () => {
  it('marks the default first, ahead of its usability', () => {
    expect(identityBadge(identity({ isDefault: true }))).toEqual({ text: '默认', tone: 'ok' })
  })

  it('marks a usable non-default row plainly', () => {
    expect(identityBadge(identity()).text).toBe('可发信')
  })

  it('names why an unusable row is unusable', () => {
    expect(identityBadge(identity({ domainStatus: 'pending_dns', usableForFrom: false })).text).toBe(
      '域名未验证',
    )
    expect(identityBadge(identity({ canSend: false, usableForFrom: false })).text).toBe(
      '域名不可发信',
    )
  })

  it('translates every domain status it can receive', () => {
    for (const status of ['not_configured', 'pending_dns', 'verifying', 'verified', 'failed', 'unknown'] as const) {
      expect(describeDomainStatus(status)).not.toContain('undefined')
      expect(describeDomainStatus(status).length).toBeGreaterThan(0)
    }
    // An unrecognised value falls back rather than printing the raw column.
    expect(describeDomainStatus('something_new')).toBe('状态未知')
  })
})

describe('empty state', () => {
  it('points at the domain page when there is no domain yet', () => {
    const state = emptyStateText([])
    expect(state.note).toContain('域名页')
  })

  it('drops the prerequisite when a usable domain exists', () => {
    const withDomain = emptyStateText([domain()])
    expect(withDomain.note).not.toContain('先到域名页')
    expect(withDomain.note).toContain('hello@')
  })
})

describe('address preview before submitting', () => {
  it('finds the domain an address belongs to', () => {
    expect(domainOfAddress('hello@Example.com', [domain()])?.id).toBe('d-1')
    expect(domainOfAddress('hello@other.test', [domain()])).toBeNull()
    expect(domainOfAddress('not-an-address', [domain()])).toBeNull()
  })

  it('warns without refusing when the address is under an unverified domain', () => {
    // C-01 allows saving it; the page must not overrule the service, but it must say
    // what the consequence is.
    const warning = addressWarning('hi@pending.example', [
      domain({ id: 'd-2', name: 'pending.example', status: 'pending_dns' }),
    ])
    expect(warning).toContain('可以保存')
    expect(warning).toContain('等待 DNS 生效')
  })

  it('says the domain is missing when it is not in the local list', () => {
    expect(addressWarning('hi@unknown.test', [domain()])).toContain('unknown.test')
  })

  it('is quiet for a usable address and for an empty field', () => {
    expect(addressWarning('hello@example.com', [domain()])).toBeNull()
    expect(addressWarning('', [domain()])).toBeNull()
  })

  it('warns about a missing @ instead of silently doing nothing', () => {
    expect(addressWarning('hello', [domain()])).toContain('@')
  })
})

describe('row text', () => {
  it('renders a dash for an unset reply-to', () => {
    expect(replyToLabel(identity())).toBe('—')
    expect(replyToLabel(identity({ replyTo: 'support@example.com' }))).toBe('support@example.com')
  })

  it('renders the display name the way a mail client does', () => {
    expect(senderLabel(identity())).toBe('hello@example.com')
    expect(senderLabel(identity({ displayName: 'Hello Team' }))).toBe(
      'Hello Team <hello@example.com>',
    )
    // An empty string is not a name; the bare address is the honest rendering.
    expect(senderLabel(identity({ displayName: '' }))).toBe('hello@example.com')
  })
})

describe('edit form', () => {
  it('is clean when nothing changed', () => {
    expect(editDirty(identity({ displayName: 'Hi' }), { displayName: 'Hi', replyTo: '' })).toBe(false)
    // Whitespace alone is not a change: C-01 refuses a no-op update, so the Save
    // button must not be enabled by a trailing space.
    expect(editDirty(identity({ displayName: 'Hi' }), { displayName: ' Hi ', replyTo: '' })).toBe(false)
  })

  it('is dirty when a value really changed', () => {
    expect(editDirty(identity(), { displayName: 'New', replyTo: '' })).toBe(true)
    expect(editDirty(identity({ replyTo: 'a@example.com' }), { displayName: '', replyTo: '' })).toBe(
      true,
    )
  })

  it('compares the reply-to case-insensitively', () => {
    // The main process lower-cases what it stores, so `A@B.CO` and `a@b.co` are the
    // same address; treating them as a change would post a no-op update.
    expect(
      editDirty(identity({ replyTo: 'support@example.com' }), {
        displayName: '',
        replyTo: 'Support@Example.com',
      }),
    ).toBe(false)
  })
})
