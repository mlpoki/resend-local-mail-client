import type { MailDatabase } from './index'

/**
 * `attachments` table access (B-06).
 *
 * The table already exists in the baseline schema (`docs/v1-scope.md` §4), so this is
 * the read/write door onto it rather than a new concept. What lives here is the state
 * machine's *type*:
 *
 *  - `pending` — a fresh row, or one whose skip B-05 withdrew. Nothing has been fetched.
 *  - `done`    — the bytes are on disk and `local_path` names them.
 *  - `failed`  — a download was attempted and did not finish. **Retryable**, which is why
 *                the row keeps its message and only loses it on success.
 *  - `skipped` — B-05 declined to inline an image. This module never writes it: the
 *                reason belongs to the archive step, and a download that is merely not
 *                started is `pending`.
 *
 * Two rules that are not obvious from the column list:
 *
 *  1. **`local_path` survives a later failure.** A re-download that fails does not make
 *     the file on disk disappear, and clearing the path would orphan it — the user could
 *     still be looking at that exact file.
 *  2. **`done` and `failed` are written independently of the mail's `sync_status`.** §4.5
 *     requires the two to be recorded separately, so nothing here reads or writes
 *     `received_emails`.
 */

/** The four values the schema's CHECK constraint allows. */
export type AttachmentDownloadStatus = 'pending' | 'done' | 'failed' | 'skipped'

export interface AttachmentRecord {
  /** The local `attachments.id`. */
  id: string
  /** The local `received_emails.id` this file belongs to. */
  emailId: string
  resendAttachmentId: string
  /** The sender's name, or `''` when it gave none (`mail.repo` stores `''`). */
  filename: string
  contentType: string | null
  size: number | null
  localPath: string | null
  downloadStatus: AttachmentDownloadStatus
  errorMessage: string | null
  createdAt: string
}

/** One attachment plus the ids a download needs to address the provider. */
export interface AttachmentLookup extends AttachmentRecord {
  /** The provider's mail id; the attachment endpoint is addressed by (mail, attachment). */
  resendEmailId: string
}

/** What the download needs to know about the mail it came from. */
export interface AttachmentMailRef {
  /** The provider's mail id. */
  resendEmailId: string
}

export interface AttachmentRepositoryOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
}

export interface AttachmentRepository {
  /** Every attachment of one mail, in insertion order. Never throws for an empty mail. */
  listForEmail(emailId: string): AttachmentRecord[]
  /** One attachment with its mail's provider id, or `null`. */
  findById(id: string): AttachmentLookup | null
  /** The mail a local attachment belongs to, or `null` for an unknown id. */
  findMailByAttachment(id: string): AttachmentMailRef | null
  /** Marks the bytes as saved. Clears any previous error. */
  markDone(input: { id: string; localPath: string }): void
  /**
   * Records a failed attempt. Keeps an existing `local_path` (see the module comment).
   *
   * Returns whether a row matched, so the caller can tell "marked" from "the attachment
   * vanished while downloading" without a second query.
   */
  markFailed(input: { id: string; message: string }): boolean
  /**
   * The absolute paths already claimed in one mail's directory.
   *
   * Deliberately `done` rows only: a `failed` row's `local_path` is a file that may or
   * may not exist, and treating it as taken would let a stale row block a real download
   * forever.
   */
  pathsForEmail(emailId: string): string[]
}

interface AttachmentRow {
  id: string
  email_id: string
  resend_attachment_id: string
  filename: string
  content_type: string | null
  size: number | null
  local_path: string | null
  download_status: string
  error_message: string | null
  created_at: string
}

interface LookupRow extends AttachmentRow {
  resend_email_id: string
}

const DOWNLOAD_STATUSES: readonly AttachmentDownloadStatus[] = [
  'pending',
  'done',
  'failed',
  'skipped',
]

/**
 * Narrows the text column to the union the schema already enforces.
 *
 * The CHECK constraint makes an unknown value impossible through this code path, so the
 * fallback is for a hand-edited database rather than a real state. `pending` is the safe
 * reading: it means "not downloaded", which is what an unknown value would be.
 */
function toStatus(raw: string): AttachmentDownloadStatus {
  return DOWNLOAD_STATUSES.find((status) => status === raw) ?? 'pending'
}

function toRecord(row: AttachmentRow): AttachmentRecord {
  return {
    id: row.id,
    emailId: row.email_id,
    resendAttachmentId: row.resend_attachment_id,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    localPath: row.local_path,
    downloadStatus: toStatus(row.download_status),
    errorMessage: row.error_message,
    createdAt: row.created_at,
  }
}

export function createAttachmentRepository(
  options: AttachmentRepositoryOptions,
): AttachmentRepository {
  const database = options.database

  const listStatement = database.prepare(
    `SELECT id, email_id, resend_attachment_id, filename, content_type, size,
            local_path, download_status, error_message, created_at
       FROM attachments
      WHERE email_id = ?
      ORDER BY created_at ASC, rowid ASC`,
  )
  /**
   * `findById` joins the mail so one query answers both ids the provider needs.
   *
   * The join is on `received_emails.id` and not on `resend_email_id`, because the
   * attachment table stores the *local* mail id and the API wants the provider's.
   */
  const findStatement = database.prepare(
    `SELECT a.id, a.email_id, a.resend_attachment_id, a.filename, a.content_type, a.size,
            a.local_path, a.download_status, a.error_message, a.created_at,
            e.resend_email_id
       FROM attachments a
       JOIN received_emails e ON e.id = a.email_id
      WHERE a.id = ?`,
  )
  const findMailStatement = database.prepare(
    `SELECT e.resend_email_id
       FROM attachments a
       JOIN received_emails e ON e.id = a.email_id
      WHERE a.id = ?`,
  )
  /**
   * Marking `done` clears `error_message`.
   *
   * A successful download supersedes whatever the last failure said, and leaving a stale
   * reason on a `done` row would make the UI offer a retry for a file it already has.
   */
  const markDoneStatement = database.prepare(
    `UPDATE attachments
        SET download_status = 'done', local_path = ?, error_message = NULL
      WHERE id = ?`,
  )
  /**
   * Marking `failed` deliberately does **not** touch `local_path`.
   *
   * The file from an earlier success is still on disk. Clearing the path would orphan it
   * and lose the only record of where it is.
   */
  const markFailedStatement = database.prepare(
    `UPDATE attachments
        SET download_status = 'failed', error_message = ?
      WHERE id = ?`,
  )
  const pathsStatement = database.prepare(
    `SELECT local_path FROM attachments
      WHERE email_id = ? AND download_status = 'done' AND local_path IS NOT NULL`,
  )

  return {
    listForEmail(emailId) {
      const rows = listStatement.all(emailId) as AttachmentRow[]
      return rows.map(toRecord)
    },

    findById(id) {
      const row = findStatement.get(id) as LookupRow | undefined
      if (row === undefined) return null
      return { ...toRecord(row), resendEmailId: row.resend_email_id }
    },

    findMailByAttachment(id) {
      const row = findMailStatement.get(id) as { resend_email_id: string } | undefined
      return row === undefined ? null : { resendEmailId: row.resend_email_id }
    },

    markDone(input) {
      markDoneStatement.run(input.localPath, input.id)
    },

    markFailed(input) {
      const result = markFailedStatement.run(input.message, input.id)
      return result.changes > 0
    },

    pathsForEmail(emailId) {
      const rows = pathsStatement.all(emailId) as { local_path: string }[]
      return rows.map((row) => row.local_path)
    },
  }
}
