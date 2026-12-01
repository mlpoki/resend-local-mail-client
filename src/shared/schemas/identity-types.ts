import type { DomainStatus } from './domain-types'

/**
 * The sender-identity contract shared by the main process, the preload bridge and
 * the renderer (`docs/v1-scope.md` §5 spells the four `identity.*` channels as
 * `SenderIdentity`, without saying what it contains).
 *
 * Precedent is `domain-types.ts`: §5 names a shape in passing, so this module is
 * where the shape is actually fixed, once, for all three processes.
 *
 * ## What is stored and what is derived
 *
 * §4's `sender_identities` has exactly seven columns — `id`, `domain_id`,
 * `email_address`, `display_name`, `reply_to`, `is_default`, `created_at` — and
 * ticket 03 pinned that list with an exact-column test. There is therefore nowhere
 * to store a `can_send` flag, even though `技术设计案` §6.2 speaks of one
 * ("本地记录 `can_send` 标志，回复时据此选择 From").
 *
 * The resolution is that no such flag *needs* storing: whether an identity may be
 * used as From is a property of its **Resend domain**, which the archive already
 * mirrors in `domains.can_send` and `domains.status`. Deriving it on read makes
 * the answer impossible to go stale — a domain that flips to unverified at the
 * next refresh greys its identities out in the same breath, with no second write
 * to forget. The three derived fields below are therefore read-only projections of
 * the joined domain row, not columns.
 *
 * `技术设计案` §6.2 also fixes the rule itself: "发件身份是否可用，取决于其所属域名
 * 是否已验证且具备发信能力". Both halves are required, which is why
 * {@link SenderIdentity.usableForFrom} is `canSend && status === 'verified'` and
 * not merely `canSend`.
 */
export interface SenderIdentity {
  id: string
  /** The `domains` row this address belongs to. Deleting that row cascades. */
  domainId: string
  /** Normalised to lower case (see `identities.repo.ts`); unique across the archive. */
  emailAddress: string
  displayName: string | null
  replyTo: string | null
  isDefault: boolean
  /** ISO timestamp. §4 has no `updated_at`, so an edit does not change this. */
  createdAt: string

  // ---- derived from the joined `domains` row ------------------------------

  /** The domain's `domain_name`, for the page (`hello@example.com` → `example.com`). */
  domainName: string
  /** The domain's internal status, so a greyed row can say why. */
  domainStatus: DomainStatus
  /** `domains.can_send`, which `docs/v1-scope.md` §4 defines as the send capability. */
  canSend: boolean
  /**
   * Whether this identity may be chosen as From — `技术设计案` §6.2's rule.
   *
   * An identity against a domain that is merely `pending_dns`, or that has sending
   * disabled, can still be **saved** (the spec's "允许用户保存为本地身份"), and it
   * still appears in the list. It just cannot be picked as the sender.
   */
  usableForFrom: boolean
}
