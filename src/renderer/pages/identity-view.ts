import type { SenderIdentity } from '../../shared/schemas/identity-types'
import type { Domain } from '../../shared/schemas/domain-types'
import { describeStatus } from './domain-view'

/**
 * The decisions the identity page makes, kept out of the component.
 *
 * Same split as `domain-view.ts`: everything that answers "what does the user get
 * told" lives here so it is unit-testable without a DOM, and the `.vue` file stays
 * a rendering of these answers. C-02's five acceptance points all land in this
 * module or the store, which is why the page can stay thin.
 *
 * An identity stays listed and editable while its domain is unavailable for sending.
 */

/**
 * Why an identity cannot be used as From, or `null` when it can.
 *
 * The reasons are distinct because the fix is: an unverified domain is "wait for
 * DNS", and a no-send domain is "turn sending on in Resend". Collapsing them into one
 * "不可用" would tell two users with two different problems the same unhelpful
 * sentence.
 *
 * Use the availability derived in the main process. The domain status explains
 * whether the user needs to complete verification or enable Sending.
 */
export type UnusableReason = 'domain-unverified' | 'domain-cannot-send'

export function unusableReason(identity: SenderIdentity): UnusableReason | null {
  if (identity.usableForFrom) return null
  // Unusable, and the two flags say which fix applies. A domain that can send but has
  // not verified yet resolves to "wait for DNS", which is the true and actionable one.
  if (identity.domainStatus !== 'verified') return 'domain-unverified'
  return 'domain-cannot-send'
}

/** The short badge next to an address. */
export function identityBadge(identity: SenderIdentity): { text: string; tone: 'ok' | 'waiting' } {
  if (identity.usableForFrom) return { text: '可发信', tone: 'ok' }
  if (unusableReason(identity) === 'domain-unverified') return { text: '域名未验证', tone: 'waiting' }
  return { text: '域名不可发信', tone: 'waiting' }
}

/** Explains why the row is unavailable as From. */
export function unusableHint(identity: SenderIdentity): string | null {
  switch (unusableReason(identity)) {
    case null:
      return null
    case 'domain-unverified':
      return (
        `${identity.domainName} 还没验证通过（当前：${describeStatus(identity.domainStatus)}）。` +
        '域名验证通过并开启发信后，这个地址就能用作发件人。'
      )
    case 'domain-cannot-send':
      return (
        `${identity.domainName} 没开启发信（Sending）。到 Resend 控制台把这个域名的 Sending 打开后，` +
        '这个地址才能作为发件人。'
      )
  }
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
      note: '发件身份需要一个已添加的域名。先到域名页添加域名，再回来登记地址。',
    }
  }
  if (!domains.some((domain) => domain.canSend && domain.status === 'verified')) {
    return {
      title: '还没有发件身份',
      note: '可以先登记地址。等所属域名验证通过且开启发信后，就能用它发信。',
    }
  }
  return {
    title: '还没有发件身份',
    note: '在可发信的域名下登记一个地址，例如 hello@你的域名。',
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
      : `本地还没有 ${named} 这个域名。先到域名页添加，再来登记。`
  }
  if (!domain.canSend || domain.status !== 'verified') {
    return (
      `${domain.name} 目前不能发信（${describeStatus(domain.status)}${domain.canSend ? '' : '，未开启 Sending'}）。` +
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
