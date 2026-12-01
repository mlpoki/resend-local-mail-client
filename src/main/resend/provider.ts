/**
 * The domain-facing half of `ResendProvider`.
 *
 * `docs/v1-implementation-spec.md` A-08 requires a local interface whose
 * implementation is the only place the SDK appears, and a fake that runs the
 * *same* contract tests as the real adapter. This file holds the interface plus
 * the shared expectations; `sdk-provider.ts` and `fake-provider.ts` implement it.
 *
 * Shapes here are deliberately provider-local, not SDK types: `DomainRecord` is
 * the shared one, so a business module never has to import from `resend`.
 */

import type { DomainRecord } from '../../shared/schemas/domain-types'

/**
 * One domain as a provider call returned it.
 *
 * `records` is `null` when the call does not carry DNS data. That distinction is
 * load-bearing: `domains.list` never returns records, so a refresh built on it
 * must not overwrite the snapshot captured by `getDomain`/`createDomain` with an
 * empty array.
 */
export interface ProviderDomain {
  resendDomainId: string
  name: string
  /** Raw Resend status string, unmapped. */
  status: string
  region: string | null
  createdAt: string | null
  /** From `capabilities.sending`. Never inferred (`docs/v1-implementation-spec.md` A-09). */
  canSend: boolean
  /** From `capabilities.receiving`. Never inferred. */
  canReceive: boolean
  records: DomainRecord[] | null
}

/** What `createDomain` should ask for. */
export interface CreateDomainRequest {
  name: string
  /**
   * Whether to request receiving capability at creation time.
   *
   * Measured 2026-11-07 (`docs/spikes/domain-records.md`): a domain created with
   * receiving disabled carries **no** `Receiving` MX record, so the page has no
   * MX to show. Requesting it up front puts the record in the create response.
   */
  receive: boolean
}

/**
 * The domain methods a business module may call.
 *
 * Four methods, not five: removal is deliberately absent because
 * `docs/v1-scope.md` §5 has no `domain.remove` channel, and adding a provider
 * method with no channel behind it would be dead weight (issue 11's cascade
 * requirement is about local deletions, not this ticket).
 */
export interface DomainProvider {
  listDomains(): Promise<ProviderDomain[]>
  createDomain(input: CreateDomainRequest): Promise<ProviderDomain>
  getDomain(resendDomainId: string): Promise<ProviderDomain>
  /** Asks Resend to re-check DNS. Returns the domain as it stands *after* the request. */
  verifyDomain(resendDomainId: string): Promise<ProviderDomain>
}

// ---------------------------------------------------------------- receiving
//
// The shapes below are V-001 §5's conclusions, which were measured against the
// live API on 2026-11-06. Two of them decide the architecture and are worth
// stating here because they are easy to "improve" into a bug:
//
//  1. **The list call carries no body.** `html` / `text` / `headers` / `raw` only
//     exist on the detail. That is why {@link InboundSummary} and
//     {@link InboundDetail} are separate types rather than one shape with optional
//     bodies: a caller that thinks it has a body when it does not would store
//     empty mail.
//  2. **Attachments come in two incompatible shapes.** The detail's
//     `attachments[]` has no `download_url` at all; only the attachment endpoints
//     do. They are {@link InboundAttachmentRef} and
//     {@link DownloadableAttachment} here, deliberately not merged.

/** One page of the receiving list. */
export interface InboundPage {
  /** Newest first, as measured (V-001 §3). */
  items: InboundSummary[]
  /**
   * Whether another page exists.
   *
   * Exposed rather than inferred from `items.length < limit`: V-001 measured that
   * a last page can be exactly full, so inferring would either stop early or
   * request one empty page every sync.
   */
  hasMore: boolean
}

/** What one list row tells us — no body, no headers. */
export interface InboundSummary {
  resendEmailId: string
  /** Present on the list (V-001 §2), so threading needs no per-mail detail call. */
  messageId: string
  /** Raw `from` header: a bare address, or `Name <address>`. Parsing happens in `core`. */
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  /** ISO-8601, as the API returns it. */
  createdAt: string
  attachmentCount: number
}

/** An attachment as the detail embeds it: metadata only, never a download URL. */
export interface InboundAttachmentRef {
  id: string
  filename: string | null
  size: number
  contentType: string
  contentId: string | null
  /** Normalised by the adapter. The raw API value is a nullable string. */
  disposition: 'inline' | 'attachment'
}

/** Everything needed to archive one mail (B-02 / B-03). */
export interface InboundDetail extends InboundSummary {
  /** `null` when the mail genuinely has no HTML part, as opposed to an empty one. */
  html: string | null
  text: string | null
  /** Lower-cased header names are *not* guaranteed by the API; `core` normalises. */
  headers: Record<string, string> | null
  /**
   * The catch-all landing address(es) — the real recipient for `address.list`.
   *
   * Only the detail carries this (V-001 §2), which is another reason the sync loop
   * fetches a detail rather than trusting the summary.
   */
  receivedFor: string[]
  attachments: InboundAttachmentRef[]
  rawDownload: { url: string; expiresAt: string } | null
}

/** An attachment that can actually be fetched. Only the attachment endpoint has these. */
export interface DownloadableAttachment {
  id: string
  filename: string | null
  size: number
  contentType: string
  disposition: 'inline' | 'attachment'
  /** Signed, and it expires; a caller must not treat expiry as terminal (V-008). */
  downloadUrl: string
  expiresAt: string
}

export interface ListInboundInput {
  /** 1..100. The adapter passes it through; the API validates the bound. */
  limit?: number | undefined
  /**
   * Exclusive cursor: "start after this id".
   *
   * V-001 §3 measured it as exclusive and non-repeating. Per ADR-0003 this is a
   * *hint* for where to start, never a correctness boundary.
   */
  after?: string | null | undefined
}

export interface InboundProvider {
  listInbound(input: ListInboundInput): Promise<InboundPage>
  getInbound(id: string, options?: { htmlFormat?: 'data_uri' | 'cid' }): Promise<InboundDetail>
  listInboundAttachments(emailId: string): Promise<DownloadableAttachment[]>
  getInboundAttachment(emailId: string, attachmentId: string): Promise<DownloadableAttachment>
}

export interface SendEmailRequest {
  from: string
  to: string[]
  cc?: string[] | undefined
  bcc?: string[] | undefined
  replyTo?: string | undefined
  subject: string
  text?: string | undefined
  html?: string | undefined
  headers?: Record<string, string> | undefined
  idempotencyKey: string
}

export interface SendEmailResponse {
  resendEmailId: string
}

export interface OutboundProvider {
  sendEmail(input: SendEmailRequest): Promise<SendEmailResponse>
}

/** All three halves, which is what production builds. */
export type ResendProvider = DomainProvider & InboundProvider & OutboundProvider
