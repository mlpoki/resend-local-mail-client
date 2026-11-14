import { randomUUID } from 'node:crypto'
import { normaliseRecipients, searchTextOf } from '../core/mime'
import type { MailDatabase } from './index'
import type { InboundAttachmentRef, InboundDetail, InboundSummary } from '../resend/provider'

/**
 * The write side of the archive: one received mail becomes one `received_emails`
 * row plus its recipients and attachment metadata (`docs/v1-scope.md` §6.1).
 *
 * Four decisions live here rather than in the sync runner, because they are about
 * the archive's invariants and not about this particular sync pass:
 *
 *  1. **`resend_email_id` is the identity.** A repeated page is an upsert, never a
 *     second row — the UNIQUE constraint is the backstop, not the mechanism.
 *     Without this, "连续触发同步 3 次，行数不变" would depend on the runner's
 *     bookkeeping being right.
 *  2. **A failed detail still lands.** §8 wants the row visible as "内容未同步"
 *     with a retry; that needs a sender and a subject, which the summary has.
 *  3. **A failure never overwrites a complete row.** A later pass whose detail call
 *     fails must not blank a mail that is already archived — the body is the whole
 *     point of the archive.
 *  4. **The whole write is one transaction.** A half-written mail (row, no
 *     recipients) would vanish from any query that joins recipients.
 *
 * `search_text` uses `core/mime`, so there is exactly one implementation of
 * "prefer the text part, otherwise strip the HTML" (B-03).
 */

export interface MailRepositoryOptions {
  database: MailDatabase
  /** Injected so tests are not clock-dependent. */
  now?: () => Date
  /** Injected for the same reason. */
  newId?: () => string
}

export interface SaveResult {
  /** The local row id, whether the row was created or updated. */
  id: string
  /** True when this call created the row; false when it updated an existing one. */
  inserted: boolean
}

export interface MailRepository {
  /** Archives a fully-fetched mail. Idempotent on `resendEmailId`. */
  saveInbound(detail: InboundDetail): SaveResult
  /**
   * Records a mail whose detail could not be fetched.
   *
   * Writes enough to render a row and marks it `sync_status='failed'`. Refuses to
   * touch a row that is already `complete`; returns `inserted: false` in that case
   * without changing anything.
   */
  saveFailedInbound(summary: InboundSummary): SaveResult
  /**
   * The ids a normal watermark pass may stop on.
   *
   * Deliberately excludes `failed` rows: a mail whose body never arrived is not
   * "synced", and letting it count would leave it blank until the next daily full
   * scan. Excluding it costs one detail call per retry and is the difference
   * between "retried on the next poll" and "broken for a day".
   *
   * **Cost.** This loads every archived id into a `Set` on every round — measured at
   * 0.2 ms / 1.2 ms / 3.6 ms / 33 ms for 100 / 1k / 10k / 50k rows
   * (`scripts/bench-watermark.ts`). That is nothing against a 1–2 s round at 10k, and it
   * stops mattering entirely once the table is large enough that this becomes the
   * dominant cost — at which point the fix is a windowed query (recent ids only), not a
   * different watermark. Recording the measurement here so the next person does not have
   * to re-derive whether it is a problem yet.
   */
  knownIds(): Set<string>
}

/** One `received_emails` row, as this module reads it back. */
interface EmailRow {
  id: string
  resend_email_id: string
  sync_status: string
}

/**
 * `headers_json` is stored as a JSON object, not a copy of the parsed fields.
 *
 * §4 keeps `message_id` and `in_reply_to` as columns *and* `headers_json` as the
 * raw record. The columns are what threading queries; the JSON is what the detail
 * view's "原始头" panel shows. Storing only the columns would lose the raw form.
 */
function serialiseHeaders(headers: Record<string, string> | null): string | null {
  return headers === null ? null : JSON.stringify(headers)
}

/**
 * Reads one header case-insensitively.
 *
 * V-003 §2 measured that every key the account returned was lower-case, but the
 * type is `Record<string, string>` and nothing guarantees that forever. One
 * `toLowerCase()` match here means threading cannot silently stop working the day
 * Resend changes casing.
 */
function headerValue(headers: Record<string, string> | null, name: string): string | null {
  if (headers === null) return null
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && value.trim().length > 0) return value.trim()
  }
  return null
}

/**
 * Strips the angle brackets `Message-ID` is conventionally wrapped in.
 *
 * `In-Reply-To` is stored without them so a comparison against `message_id` does
 * not depend on the sender having formatted both the same way (B-04's job; this
 * just keeps the column consistent).
 */
function bareMessageId(raw: string | null): string | null {
  if (raw === null) return null
  const trimmed = raw.trim().replace(/^<(.*)>$/s, '$1').trim()
  return trimmed.length > 0 ? trimmed : null
}

export function createMailRepository(options: MailRepositoryOptions): MailRepository {
  const database = options.database
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())

  const findStatement = database.prepare(
    'SELECT id, resend_email_id, sync_status FROM received_emails WHERE resend_email_id = ?',
  )
  const insertStatement = database.prepare(
    `INSERT INTO received_emails
       (id, resend_email_id, thread_id, from_address, subject, text_body, html_body,
        search_text, headers_json, message_id, in_reply_to, received_at, sync_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const updateStatement = database.prepare(
    `UPDATE received_emails
        SET thread_id = ?, from_address = ?, subject = ?, text_body = ?, html_body = ?,
            search_text = ?, headers_json = ?, message_id = ?, in_reply_to = ?,
            received_at = ?, sync_status = ?
      WHERE resend_email_id = ?`,
  )
  const deleteRecipients = database.prepare('DELETE FROM email_recipients WHERE email_id = ?')
  const insertRecipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )
  /**
   * Insert-or-ignore for attachments, and deliberately **not** an upsert.
   *
   * B-06 owns `download_status` and `local_path`. A re-sync that overwrote them
   * with `pending`/`NULL` would orphan a file that had already been downloaded,
   * so this only supplies the metadata a fresh row needs.
   */
  const insertAttachment = database.prepare(
    `INSERT INTO attachments
       (id, email_id, resend_attachment_id, filename, content_type, size, download_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT (email_id, resend_attachment_id) DO NOTHING`,
  )

  function writeRecipients(
    emailId: string,
    input: Parameters<typeof normaliseRecipients>[0],
  ): void {
    deleteRecipients.run(emailId)
    // The mail's recipients are a full statement of its addressing, so replacing
    // them is right; attachments are not, which is why they use DO NOTHING.
    const rows = normaliseRecipients(input)
    for (const row of rows) insertRecipient.run(emailId, row.address, row.kind)
  }

  function writeAttachments(emailId: string, attachments: readonly InboundAttachmentRef[]): void {
    const timestamp = now().toISOString()
    for (const attachment of attachments) {
      insertAttachment.run(
        newId(),
        emailId,
        attachment.id,
        attachment.filename ?? '',
        attachment.contentType,
        attachment.size,
        timestamp,
      )
    }
  }

  return {
    saveInbound(detail) {
      const timestamp = now().toISOString()
      const messageId = bareMessageId(headerValue(detail.headers, 'message-id') ?? detail.messageId)
      const inReplyTo = bareMessageId(headerValue(detail.headers, 'in-reply-to'))
      const searchText = searchTextOf({ text: detail.text, html: detail.html })
      // B-04 owns thread merging (References reverse-scan → `in_reply_to` → own
      // `message_id` → `resend_email_id`). None of that happens here; this is **step 3
      // of 3** in that ladder, applied unconditionally because a row must have *some*
      // `thread_id` and an empty one would make every later thread query ambiguous.
      // When B-04 lands it will resolve the parent first and fall through to this same
      // fallback, so the rule stays in one place.
      const threadId = messageId ?? detail.resendEmailId

      const result = database.transaction((): SaveResult => {
        const existing = findStatement.get(detail.resendEmailId) as EmailRow | undefined

        if (existing === undefined) {
          const id = newId()
          insertStatement.run(
            id,
            detail.resendEmailId,
            threadId,
            detail.from,
            detail.subject,
            detail.text,
            detail.html,
            searchText,
            serialiseHeaders(detail.headers),
            messageId,
            inReplyTo,
            detail.createdAt,
            'complete',
            timestamp,
          )
          writeRecipients(id, {
            to: detail.to,
            cc: detail.cc,
            bcc: detail.bcc,
            receivedFor: detail.receivedFor,
          })
          writeAttachments(id, detail.attachments)
          return { id, inserted: true }
        }

        updateStatement.run(
          threadId,
          detail.from,
          detail.subject,
          detail.text,
          detail.html,
          searchText,
          serialiseHeaders(detail.headers),
          messageId,
          inReplyTo,
          detail.createdAt,
          'complete',
          detail.resendEmailId,
        )
        writeRecipients(existing.id, {
          to: detail.to,
          cc: detail.cc,
          bcc: detail.bcc,
          receivedFor: detail.receivedFor,
        })
        writeAttachments(existing.id, detail.attachments)
        return { id: existing.id, inserted: false }
      })()

      return result
    },

    saveFailedInbound(summary) {
      const result = database.transaction((): SaveResult => {
        const existing = findStatement.get(summary.resendEmailId) as EmailRow | undefined

        if (existing !== undefined) {
          // Never downgrade a complete row: a transient detail failure on a later
          // pass must not throw away a body that is already archived.
          return { id: existing.id, inserted: false }
        }

        const id = newId()
        const timestamp = now().toISOString()
        insertStatement.run(
          id,
          summary.resendEmailId,
          summary.messageId.length > 0 ? bareMessageId(summary.messageId) : summary.resendEmailId,
          summary.from,
          summary.subject,
          null,
          null,
          '',
          null,
          bareMessageId(summary.messageId),
          null,
          summary.createdAt,
          'failed',
          timestamp,
        )
        writeRecipients(id, {
          to: summary.to,
          cc: summary.cc,
          bcc: summary.bcc,
        })
        return { id, inserted: true }
      })()

      return result
    },

    knownIds() {
      const rows = database
        .prepare("SELECT resend_email_id FROM received_emails WHERE sync_status IN ('complete','partial')")
        .all() as { resend_email_id: string }[]
      return new Set(rows.map((row) => row.resend_email_id))
    },
  }
}
