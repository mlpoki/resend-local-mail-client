/**
 * The `mail.get` answer (`docs/v1-scope.md` §5's `MailDetail`, B-11).
 *
 * §5 names the channel and the type but never spells the type out; this file is that
 * spelling, and it lives in `shared/` for the same reason `mail-types.ts` does: the main
 * process produces it, the renderer consumes it, and a hand-written copy on either side would
 * drift into agreement only by luck.
 *
 * **Why this is not `MailListRow` with extra fields.** A list row is deliberately bodyless
 * (`mail-types.ts` says so) and a detail carries the two bodies plus the raw headers. Keeping
 * them apart is what stops a future "just reuse the row shape" from shipping 200 bodies across
 * the bridge to draw 200 lines of text.
 *
 * **What the raw headers are for, and what they are not.** §5.2 (design doc) wants an
 * "原始邮件头（高级模式）" panel so a user can see what the sender actually wrote. They are
 * *not* a second addressing source: `to` / `cc` come from `email_recipients`, which is what
 * the list filters on, so the panel and the envelope cannot disagree.
 */

import type { MailSyncStatus } from './mail-types'

/**
 * The four `attachments.download_status` values `docs/v1-scope.md` §4's CHECK allows.
 *
 * Declared here rather than only in `main/db` because the *renderer* also reasons about them
 * (which states offer a download, which say "retry"), and `shared/` is the only place both sides
 * may import. `main/db/narrowing.ts` re-exports this list rather than restating it, so a fifth
 * value is a one-line change instead of three.
 */
export const ATTACHMENT_DOWNLOAD_STATUSES = ['pending', 'done', 'failed', 'skipped'] as const

export type AttachmentDownloadStatus = (typeof ATTACHMENT_DOWNLOAD_STATUSES)[number]

/** One attachment as the detail shows it. */
export interface MailAttachment {
  /** The local `attachments.id`, which is what `attachment.download` takes. */
  id: string
  /** The sender's filename, or `''` when it gave none. Untrusted: shown, never used as a path. */
  filename: string
  /** The sender's declared type, or `null`. Untrusted, display only. */
  contentType: string | null
  /** The sender's declared size in bytes, or `null`. Never a measurement of the local file. */
  size: number | null
  /**
   * Where the file stands. `skipped` is B-05's inline-image decline, not a user action, so the
   * UI must not offer a download for it as if it were pending.
   */
  downloadStatus: AttachmentDownloadStatus
  /** Why a download failed, or why an inline image was skipped (`too-large` / `failed`). */
  errorMessage: string | null
}

/** One raw header, in the order the detail view lists it. */
export interface RawHeader {
  /** Lower-cased, as the archive stores it (V-003 measured all-lowercase keys). */
  name: string
  value: string
}

/**
 * A fully-read mail.
 *
 * `htmlBody` is the *archived* HTML, which B-05 has already rewritten: `cid:` images that
 * could be inlined are `data:` URIs at this point, and the rest carry their skip reason on the
 * attachment. Rendering is therefore a pure function of this record — the renderer never asks
 * the network for anything.
 */
export interface MailDetail {
  id: string
  threadId: string
  /** As stored: the sender's own casing, possibly `Name <addr>`. */
  from: string
  /** Lower-cased landing address(es) (`email_recipients` `kind='to'`). Empty is possible for a
   * `failed` placeholder written before its detail arrived. */
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  /** ISO-8601, as Resend returned it. */
  receivedAt: string
  textBody: string | null
  htmlBody: string | null
  attachments: MailAttachment[]
  /**
   * The sender's headers, minus anything that could carry a credential.
   *
   * Empty for a `failed` placeholder: it was written from a summary, which has no headers.
   */
  headers: RawHeader[]
  messageId: string | null
  inReplyTo: string | null
  syncStatus: MailSyncStatus
  /** ISO-8601 when soft-deleted; omitted for live mail. */
  deletedAt?: string | null
}
