import { AppErrorException } from '../../shared/errors'
import type { MailAttachment, MailDetail } from '../../shared/schemas/mail-detail'
import { buildRawHeaders } from '../core/headers'
import type { MailDatabase } from './index'
import { toDownloadStatus, toSyncStatus } from './narrowing'

/**
 * `mail.get` (B-11): one archived mail, whole.
 *
 * The read side of the detail page, and the counterpart to `mail.query.ts`'s rule that a list
 * row is bodyless. Four queries, one answer: the mail, its recipients, its attachments, and its
 * stored headers. They are separate statements rather than one wide join because the three
 * child tables are independent — a join would multiply rows by recipients × attachments and
 * then need de-duplicating in JS.
 *
 * **What is deliberately not read.** `resend_email_id` stays in the main process: it is the
 * provider's handle, and a renderer that had it could be reasoned into calling the API directly.
 * `local_path` is likewise absent from attachments — the page needs an id to download and a
 * status to explain, not a filesystem path. Both are the same principle: the contract carries
 * what the page shows, and no more.
 */

interface EmailRow {
  id: string
  thread_id: string
  from_address: string
  subject: string
  text_body: string | null
  html_body: string | null
  headers_json: string | null
  message_id: string | null
  in_reply_to: string | null
  received_at: string
  sync_status: string
  deleted_at: string | null
}

interface RecipientRow {
  address: string
  kind: string
}

interface AttachmentRow {
  id: string
  filename: string
  content_type: string | null
  size: number | null
  download_status: string
  error_message: string | null
}

/**
 * Parses `headers_json`, treating anything unreadable as "no headers".
 *
 * A malformed blob is not worth failing the whole detail for: the body, the recipients and the
 * attachments are all still readable, and the panel is explicitly an advanced surface. Failing
 * closed (returning `[]`) means the worst case is a collapsed, empty panel.
 */
export function parseHeaders(json: string | null): Record<string, string> | null {
  if (json === null) return null
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') headers[name] = value
    }
    return headers
  } catch {
    return null
  }
}

function toAttachment(row: AttachmentRow): MailAttachment {
  return {
    id: row.id,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    downloadStatus: toDownloadStatus(row.download_status),
    errorMessage: row.error_message,
  }
}

/**
 * Reads one mail.
 *
 * **A missing row throws `RECEIVE_FAILED`.** §8 confines `INVALID_ARGUMENT` to a Zod refusal, and
 * the id here was well-formed — it simply is not in the archive, which is what a stale list looks
 * like (a poll can remove a row while the user is clicking it). §8 renders `RECEIVE_FAILED` as
 * "this mail's content is not synced, retry", which is exactly the situation.
 */
export function getMailDetail(database: MailDatabase, input: { id: string }): MailDetail {
  const email = database
    .prepare(
      `SELECT id, thread_id, from_address, subject, text_body, html_body, headers_json,
              message_id, in_reply_to, received_at, sync_status, deleted_at
         FROM received_emails
        WHERE id = ?`,
    )
    .get(input.id) as EmailRow | undefined

  if (email === undefined) {
    throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${input.id}`)
  }

  const recipients = database
    .prepare(
      `SELECT address, kind
         FROM email_recipients
        WHERE email_id = ?
        ORDER BY kind, address`,
    )
    .all(email.id) as RecipientRow[]

  // Attachments keep insertion order: it is the order the sender listed them in, which is the
  // order the detail page should show them in.
  const attachments = database
    .prepare(
      `SELECT id, filename, content_type, size, download_status, error_message
         FROM attachments
        WHERE email_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(email.id) as AttachmentRow[]

  const byKind = (kind: string): string[] =>
    recipients.filter((row) => row.kind === kind).map((row) => row.address)

  return {
    id: email.id,
    threadId: email.thread_id,
    from: email.from_address,
    to: byKind('to'),
    cc: byKind('cc'),
    bcc: byKind('bcc'),
    subject: email.subject,
    receivedAt: email.received_at,
    textBody: email.text_body,
    htmlBody: email.html_body,
    attachments: attachments.map(toAttachment),
    headers: buildRawHeaders(parseHeaders(email.headers_json)),
    messageId: email.message_id,
    inReplyTo: email.in_reply_to,
    syncStatus: toSyncStatus(email.sync_status),
    ...(email.deleted_at !== null ? { deletedAt: email.deleted_at } : {}),
  }
}

export interface ReplySourceEmail {
  id: string
  fromAddress: string
  subject: string
  messageId: string | null
  headers: Record<string, string> | null
  recipients: Array<{ address: string; kind: string }>
}

/** Reads the fields `reply.prepare` needs for one received email, or `null` if absent. */
export function getReplySourceEmail(
  database: MailDatabase,
  emailId: string,
): ReplySourceEmail | null {
  const email = database
    .prepare(
      `SELECT id, from_address, subject, message_id, headers_json
         FROM received_emails
        WHERE id = ?`,
    )
    .get(emailId) as
    | {
        id: string
        from_address: string
        subject: string
        message_id: string | null
        headers_json: string | null
      }
    | undefined

  if (email === undefined) return null

  const recipients = database
    .prepare(
      `SELECT address, kind
         FROM email_recipients
        WHERE email_id = ?
        ORDER BY kind, address`,
    )
    .all(email.id) as RecipientRow[]

  return {
    id: email.id,
    fromAddress: email.from_address,
    subject: email.subject,
    messageId: email.message_id,
    headers: parseHeaders(email.headers_json),
    recipients,
  }
}
