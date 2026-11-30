import {
  MAIL_SYNC_STATUSES,
  type MailSyncStatus,
} from '../../shared/schemas/mail-types'
import {
  ATTACHMENT_DOWNLOAD_STATUSES,
  type AttachmentDownloadStatus,
} from '../../shared/schemas/mail-detail'

/**
 * Narrowing the archive's two CHECK-constrained text columns to their unions.
 *
 * Both existed as private copies in `mail.query.ts` and `mail-detail.query.ts` — byte-identical,
 * each with its own paragraph of reasoning. The reasoning was the same paragraph, which is how two
 * copies announce that they are one rule: a fallback choice is a statement about how to read a
 * database that disagrees with its own schema, and two statements could disagree.
 *
 * The status lists themselves live in `shared/` (`mail-types.ts` and `mail-detail.ts`), because
 * the renderer reasons about them too. This module owns only the *narrowing*, and its two
 * fallbacks are deliberately different:
 *
 *  - **`sync_status` → `partial`.** It says "we cannot promise this is whole" without claiming
 *    the body is gone, which is the honest reading of a value the CHECK would have rejected.
 *  - **`download_status` → `pending`.** It means "not downloaded", and `pending` is the only
 *    value that is true of a file the app has no path for. Falling back to `done` would claim
 *    bytes on disk that nothing wrote.
 */

const SYNC_STATUSES = MAIL_SYNC_STATUSES

export { ATTACHMENT_DOWNLOAD_STATUSES, type AttachmentDownloadStatus }

export function toSyncStatus(raw: string): MailSyncStatus {
  return SYNC_STATUSES.find((status) => status === raw) ?? 'partial'
}

export function toDownloadStatus(raw: string): AttachmentDownloadStatus {
  return ATTACHMENT_DOWNLOAD_STATUSES.find((status) => status === raw) ?? 'pending'
}
