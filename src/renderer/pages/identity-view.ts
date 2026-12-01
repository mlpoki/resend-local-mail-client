import type { SenderIdentity } from '../../shared/schemas/identity-types'
import type { Domain } from '../../shared/schemas/domain-types'

/**
 * The decisions the identity page makes, kept out of the component.
 *
 * Same split as `domain-view.ts`: everything that answers "what does the user get
 * told" lives here so it is unit-testable without a DOM, and the `.vue` file stays
 * a rendering of these answers. C-02's five acceptance points all land in this
 * module or the store, which is why the page can stay thin.
 *
 * The rule running through it — the one C-02 states in two different words — is
 * that **an identity against a domain that cannot send is still listed, still
 * editable, and cannot be chosen as From.** Neither "hide it" nor "just warn" is
 * acceptable: it is a saved thing the user made, and it is unusable until the
 * domain verifies.
 */

/**
 * Why an identity cannot be used as From, or `null` when it can.
 *
 * The reasons are distinct because the fix is: an unverified domain is "wait for
 * DNS", and a no-send domain is "turn sending on in Resend". Collapsing them into one
 * "不可用" would tell two users with two different problems the same unhelpful
 * sentence.
 *
 * **The first condition is the important one.** `usableForFrom` is the authority — it
 * came from the joined domain row in the main process — so a row that arrives with
 * `usableForFrom: false` is unusable *whatever* its other fields say. An earlier
 * version keyed off `domainStatus === 'verified' && canSend` and returned `null` for a
 * row that was false-but-looked-fine, which produced a **disabled From control with no
 * explanation**: the worst possible combination, because the only feedback was a
 * control that silently refused.
 *
 * There used to be a third reason, `domain-missing`, for an identity whose domain row
 * had vanished. It is gone: `SELECT_IDENTITY` INNER JOINs `domains`, so such a row is
 * not returned at all — the branch was unreachable, and a case that cannot happen is
 * not a case. A row whose domain disappears is handled where it actually is: the row
 * stops existing, and the page's next read shows one fewer identity.
 */
export type UnusableReason = 'domain-unverified' | 'domain-cannot-send'

export function unusableReason(identity: SenderIdentity): UnusableReason | null {
  if (identity.usableForFrom) return null
  // Unusable, and the two flags say which fix applies. A domain that can send but has
  // not verified yet resolves to "wait for DNS", which is the true and actionable one.
  if (identity.domainStatus !== 'verified') return 'domain-unverified'
  return 'domain-cannot-send'
}

/**
 * Whether a row may be picked in a From control.
 *
 * One function for the whole app, so the identity page, the compose picker (C-06)
 * and `reply.prepare`'s ladder (C-05) cannot disagree about what "可用" means. It
 * reads `usableForFrom` rather than re-deriving the rule: the main process derived
 * it from the joined domain row, and a second derivation here is how the two would
 * drift.
 */
export function isSelectableAsFrom(identity: SenderIdentity): boolean {
  return identity.usableForFrom
}

/** The short badge next to an address. */
export function identityBadge(identity: SenderIdentity): { text: string; tone: 'ok' | 'waiting' | 'muted' } {
  if (identity.isDefault) return { text: '默认', tone: 'ok' }
  if (identity.usableForFrom) return { text: '可发信', tone: 'muted' }
  if (unusableReason(identity) === 'domain-unverified') return { text: '域名未验证', tone: 'waiting' }
  return { text: '域名不可发信', tone: 'waiting' }
}

/**
 * Why the From control refuses this row, in one sentence that names the next step.
 *
 * Used as the row's `title` and as the inline note, so a disabled control is never a
 * dead end with no explanation. It is total: every row for which
 * {@link isSelectableAsFrom} is false has a non-null hint, which is the invariant an
 * earlier version broke (see {@link unusableReason}).
 */
export function unusableHint(identity: SenderIdentity): string | null {
  switch (unusableReason(identity)) {
    case null:
      return null
    case 'domain-unverified':
      return (
        `${identity.domainName} 还没验证通过（当前：${describeDomainStatus(identity.domainStatus)}），` +
        '所以这个地址暂时不能作为发件人。等域名验证完成后它会自动可用。'
      )
    case 'domain-cannot-send':
      return (
        `${identity.domainName} 没开启发信（Sending）。到 Resend 控制台把这个域名的 Sending 打开后，` +
        '这个地址才能作为发件人。'
      )
  }
}

/** Labels for the domain statuses, matching the domain page's wording. */
const DOMAIN_STATUS_LABELS: Record<string, string> = {
  not_configured: '等待添加 DNS',
  pending_dns: '等待 DNS 生效',
  verifying: '验证中',
  verified: '已验证',
  failed: '验证失败',
  unknown: '状态未知',
}

export function describeDomainStatus(status: string): string {
  return DOMAIN_STATUS_LABELS[status] ?? '状态未知'
}

/**
 * The one-line empty state.
 *
 * It names the prerequisite rather than only saying "nothing here": C-02's empty
 * state is the first thing a new user sees on this page, and the reason there is
 * nothing to show is that no domain has been added yet.
 */
export function emptyStateText(domains: readonly Domain[]): { title: string; note: string } {
  if (domains.length === 0) {
    return {
      title: '还没有发件身份',
      note: '发件身份要依附于一个域名。先到域名页添加并验证域名，再回来登记要用来发信的地址。',
    }
  }
  return {
    title: '还没有发件身份',
    note: '上面的域名已经可以用了，登记一个地址（例如 hello@你的域名）就能从这里发信。',
  }
}

/**
 * Which domain an address belongs to, or `null` when it is not one of ours.
 *
 * The page uses this to preview the consequence *before* the user submits: picking
 * an address under an unverified domain is allowed by C-01 but produces an unusable
 * identity, and discovering that after the fact is a worse experience than being
 * told while typing.
 */
export function domainOfAddress(address: string, domains: readonly Domain[]): Domain | null {
  const at = address.lastIndexOf('@')
  if (at <= 0) return null
  const domainName = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
  return domains.find((domain) => domain.name.toLowerCase() === domainName) ?? null
}

/**
 * A warning for an address that would be saved-but-unusable, or `null`.
 *
 * Deliberately *not* a refusal: C-01 says the identity may be saved, and refusing
 * here would be the page overruling the service. The warning exists so the choice is
 * informed.
 */
export function addressWarning(address: string, domains: readonly Domain[]): string | null {
  if (address.trim().length === 0) return null
  const domain = domainOfAddress(address, domains)
  if (domain === null) {
    const at = address.lastIndexOf('@')
    const named = at > 0 ? address.slice(at + 1).trim().toLowerCase() : ''
    return named.length === 0
      ? '地址里要有 @ 和域名，例如 hello@example.com。'
      : `本地还没有 ${named} 这个域名。先到域名页添加并验证，再来登记。`
  }
  if (!domain.canSend || domain.status !== 'verified') {
    return (
      `${domain.name} 目前不能发信（${describeDomainStatus(domain.status)}${domain.canSend ? '' : '，未开启 Sending'}）。` +
      '这个身份可以保存，但在域名可用之前不会被选作发件人。'
    )
  }
  return null
}

/**
 * The reply-to shown in a row, or a dash.
 *
 * `replyTo` is optional and `null` is the common case; rendering an empty cell
 * would read as "the field is broken" rather than "not set".
 */
export function replyToLabel(identity: SenderIdentity): string {
  return identity.replyTo ?? '—'
}

/** `Name <address>` when a display name exists, else the bare address. */
export function senderLabel(identity: SenderIdentity): string {
  return identity.displayName === null || identity.displayName.length === 0
    ? identity.emailAddress
    : `${identity.displayName} <${identity.emailAddress}>`
}

/**
 * Whether the defaults in the edit form would be a no-op.
 *
 * C-01 refuses an update with nothing to change (`INVALID_ARGUMENT`), so the page
 * must not offer a Save button that is guaranteed to fail. Comparing trimmed values
 * is deliberate: a user who adds a trailing space to a name changed nothing.
 */
export function editDirty(
  identity: SenderIdentity,
  draft: { displayName: string; replyTo: string },
): boolean {
  const nextName = draft.displayName.trim().length === 0 ? null : draft.displayName.trim()
  const nextReplyTo = draft.replyTo.trim().length === 0 ? null : draft.replyTo.trim().toLowerCase()
  return nextName !== identity.displayName || nextReplyTo !== identity.replyTo
}
