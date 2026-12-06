import { randomUUID } from 'node:crypto'
import { AppErrorException } from '../../shared/errors'
import { normaliseRecipients, searchTextOf } from '../core/mime'
import {
  bareMessageId,
  resolveThread,
  threadingInputFromHeaders,
} from '../core/threading'
import type { InlineSkip } from '../core/sync/inline-images'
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
 * Two more rules were added by later tickets and are stated where they live rather
 * than here, because each is one line of SQL with its own reasoning:
 *
 *  - **`thread_id` is settled once** (B-04): {@link MailRepository.saveInbound}.
 *  - **`cid:` skip markers are written after the ingest** (B-05):
 *    {@link MailRepository.applyInlineImages}.
 *
 * `search_text` uses `core/mime`, so there is exactly one implementation of
 * "prefer the text part, otherwise strip the HTML" (B-03).
 */

export interface MailRepositoryOptions {
  database: MailDatabase
  warn?: (error: unknown) => void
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

/**
 * How B-05's skips are stored (`InlineSkip` from `core/sync/inline-images`).
 *
 * Re-exported rather than redeclared: the archive and the inliner must agree on the
 * token, and two structurally identical declarations are how they would stop agreeing.
 *
 * `skipped` is the schema's own value for "we looked and decided not to take it". Both
 * reasons land there rather than one being `failed`, and that is deliberate: `failed`
 * is B-06's *retryable* file-download state, whereas inlining is a one-time archive
 * step — the body is already stored, so nothing would re-attempt it a minute later.
 * Leaving these rows in `pending`/`failed` would make B-06 retry an inline image
 * forever for no benefit.
 *
 * The reason is kept in `error_message` as a machine token so the renderer can say
 * "过大" or "下载失败" instead of showing a silently broken image.
 */
export type InlineSkipMarker = InlineSkip

/** What `setFlags` accepts: at least one flag, each independently optional (B-12). */
export interface SetFlagsInput {
  id: string
  /**
   * `undefined` and `false` are different requests: `undefined` means "leave this flag
   * alone", `false` means "clear it". Stated explicitly because `exactOptionalPropertyTypes`
   * is on and the distinction is the caller's, not the type system's.
   */
  isRead?: boolean | undefined
  isStarred?: boolean | undefined
  isArchived?: boolean | undefined
}

/** One post-archive inline-image update (B-05). */
export interface ApplyInlineImagesInput {
  /** The provider id of the mail whose body was re-resolved. */
  resendEmailId: string
  /** The HTML to store, or `null` when the original had no HTML part. */
  html: string | null
  /** The detail's attachments, used to tell `inline` images from ordinary files. */
  attachments: readonly InboundAttachmentRef[]
  /**
   * Images this pass could not inline. Always the *complete* answer for the mail, not a
   * delta, because it is what withdraws markers that no longer apply.
   */
  skipped: readonly InlineSkipMarker[]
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
   * Replaces the archived HTML body and the B-05 skip markers, together.
   *
   * The second half of the ingest, and it exists as its own call because
   * `docs/v1-scope.md` §6.2 rule 3 puts the `cid:` image download **after** the archive
   * transaction: the row and its attachments land first, so a slow image cannot delay
   * them, and this step fills in the resolved body afterwards.
   *
   * Idempotent, and a no-op on a row that is not `complete` (there is no body to
   * improve, and writing one would make a placeholder look archived). Returns nothing:
   * the caller already knows what it inlined.
   */
  applyInlineImages(input: ApplyInlineImagesInput): void
  /**
   * Moves the read / starred / archived flags on one mail (B-12).
   *
   * The list is optimistic, so this is the write the UI has already shown by the time it
   * runs; a silent no-op would leave a row that flipped and never flipped back.
   *
   * Three rules, each a way the obvious implementation lies:
   *
   *  1. **Only the named flags move.** The renderer sends what the user changed, and
   *     `undefined` means "leave it" — not "false". Clearing an unmentioned flag would make
   *     marking a mail read silently unstar it.
   *  2. **An unknown id throws.** A row that is not there means the caller's list is stale;
   *     answering `ok` would confirm a change against nothing.
   *  3. **An empty patch throws.** There is nothing to confirm, and `ok` would make the
   *     caller's optimistic update look written.
   *
   * `deleted_at` is deliberately untouched: §6.5 owns deletion and restoration, and
   * archiving a trashed mail must not quietly rescue it. A database failure surfaces as
   * `DATABASE_ERROR` because §8 routes that code to the dialog the renderer's rollback
   * names.
   */
  setFlags(input: SetFlagsInput): void
  /** Marks a mail as deleted (`deleted_at`), moving it to the trash folder. */
  softDelete(id: string): void
  /** Clears `deleted_at`, returning a trashed mail to its original live flags/folder. */
  restore(id: string): void
  permanentDelete(id: string): { deletedCount: number; attachmentPaths: string[] }
  /** Permanently removes all trashed mails and returns their downloaded attachment paths. */
  emptyTrash(): { deletedCount: number; attachmentPaths: string[] }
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
  isPermanentlyDeleted(resendEmailId: string): boolean
}

/** One `received_emails` row, as this module reads it back. */
interface EmailRow {
  id: string
  resend_email_id: string
  thread_id: string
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

export function createMailRepository(options: MailRepositoryOptions): MailRepository {
  const database = options.database
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())

  const tombstone = database.prepare('SELECT 1 FROM deleted_email_tombstones WHERE resend_email_id = ?')
  const findStatement = database.prepare(
    'SELECT id, resend_email_id, thread_id, sync_status FROM received_emails WHERE resend_email_id = ?',
  )
  /**
   * "What thread does this message id belong to?"
   *
   * The mailbox needs at least `thread_id` and `sync_status` here. Two rows can
   * share a `message_id` only if a sender reused one; the oldest local row wins,
   * because that is the one a later reply can have been written against.
   */
  const threadLookupStatement = database.prepare(
    `SELECT thread_id FROM received_emails
      WHERE message_id = ?
      ORDER BY created_at ASC
      LIMIT 1`,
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
   * Insert-or-ignore for attachment metadata, and deliberately **not** an upsert.
   *
   * `download_status` and `local_path` belong to whoever sets them: B-06 for a file the
   * user downloads, B-05 for an inline image it could not resolve (see
   * {@link markAttachmentSkipped}). A re-sync that reset the row to `pending`/`NULL`
   * would orphan a downloaded file and erase a skip reason, so this only supplies the
   * metadata a fresh row needs.
   */
  const insertAttachment = database.prepare(
    `INSERT INTO attachments
       (id, email_id, resend_attachment_id, filename, content_type, size, download_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT (email_id, resend_attachment_id) DO NOTHING`,
  )
  /**
   * Records why an inline image is missing from the archived body (B-05).
   *
   * Moves a row that is `pending` **or already `skipped`**. Both matter:
   *
   *  - `pending` is the normal first answer for a fresh mail;
   *  - `skipped` is the *next* sync's answer, and the reason may have changed
   *    (`failed` last time, `too-large` now that the detail reports a bigger size).
   *    A `WHERE download_status = 'pending'` guard would leave the stale reason in
   *    place forever, and the reason is what the UI shows.
   *
   * Deliberately never touches `done` (the user saved the file) or `failed` (B-06's
   * retryable state): those are B-06's to move, not this step's.
   */
  const markAttachmentSkipped = database.prepare(
    `UPDATE attachments
        SET download_status = 'skipped', error_message = ?
      WHERE email_id = ? AND resend_attachment_id = ?
        AND download_status IN ('pending','skipped')`,
  )
  /**
   * Withdraws a previous skip, when a later pass managed to inline the image.
   *
   * A skip describes the *archived body*: "this image is missing from the stored HTML".
   * If the next scan gets the bytes the body gains the image, so the marker has to go
   * with it — otherwise the row would claim a picture is missing that the mail shows.
   *
   * Scope is `skipped` only. `done` belongs to B-06 (the user saved the file) and
   * `failed` to its retry state; neither is this step's to move.
   */
  const clearAttachmentSkip = database.prepare(
    `UPDATE attachments
        SET download_status = 'pending', error_message = NULL
      WHERE email_id = ? AND resend_attachment_id = ? AND download_status = 'skipped'`,
  )
  /**
   * Stores a body that changed after the archive write (B-05 inlining).
   *
   * `docs/v1-scope.md` §6.2 rule 3 puts the `cid:` download *after* the ingest
   * transaction, so the inlined HTML arrives one step later than the row. Only the two
   * body columns move: `search_text` is derived from the text part (which inlining
   * never changes) and every other column belongs to the ingest write.
   *
   * Guarded on `sync_status = 'complete'` on purpose. A `failed` placeholder has no
   * body to improve, and letting this write one would make a row look archived while
   * missing its recipients and attachments.
   */
  const updateHtmlBody = database.prepare(
    `UPDATE received_emails
        SET html_body = ?
      WHERE resend_email_id = ? AND sync_status = 'complete'`,
  )

  /**
   * `setFlags`'s existence check, then its write.
   *
   * `COALESCE(:flag, column)` is the whole partial-update rule: a `null` parameter means
   * "the caller did not name this flag", and substituting the column's own value makes the
   * statement a no-op for it. Written as SQL rather than built by string concatenation
   * because the alternative has four code paths (one per combination of named flags) and
   * only one of them would be covered by a test.
   */
  const setFlagsStatement = database.prepare(
    `UPDATE received_emails
        SET is_read = COALESCE(:isRead, is_read),
            is_starred = COALESCE(:isStarred, is_starred),
            is_archived = COALESCE(:isArchived, is_archived)
      WHERE id = :id`,
  )
  const softDeleteStatement = database.prepare(
    `UPDATE received_emails
        SET deleted_at = COALESCE(deleted_at, ?)
      WHERE id = ?`,
  )
  const restoreStatement = database.prepare(
    `UPDATE received_emails
        SET deleted_at = NULL
      WHERE id = ?`,
  )
  const trashedAttachmentPathsStatement = database.prepare(
    `SELECT a.local_path
       FROM attachments a
       JOIN received_emails e ON e.id = a.email_id
      WHERE e.deleted_at IS NOT NULL AND a.local_path IS NOT NULL`,
  )
  const emptyTrashStatement = database.prepare(
    'DELETE FROM received_emails WHERE deleted_at IS NOT NULL',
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

  /**
   * Records why `cid:` images are missing from the archived body (B-05).
   *
   * Called **after** the mail's own transaction, because `docs/v1-scope.md` §6.2 rule 3
   * puts the image download after the archive write. That makes it a separate
   * statement, so it has to be idempotent: the next scan re-runs it with a fresh answer.
   *
   * Three rules, each from a way the naive version lied:
   *
   *  1. **Only `inline` attachments are considered.** A `skipped` ordinary file belongs
   *     to B-06's state machine; clearing it because this pass happened not to inline an
   *     image would resurrect a file that was deliberately declined.
   *  2. **A skip overwrites a previous skip, whatever its value.** The reason is what
   *     the UI uses to explain the gap, so `failed` → `too-large` must update. It still
   *     refuses to overwrite `done`, which is B-06's.
   *  3. **`skips` is the complete answer for the mail**, not a delta — that is what lets
   *     an image this pass *did* inline have its old marker withdrawn.
   *
   * **Reachability of the withdrawal.** The current sync runner calls
   * `applyInlineImages` once per newly-archived mail, and a `complete` row is never
   * re-fetched (ADR-0003: `knownIds()` reports it, even on a full scan), so in
   * production a marker only ever moves `pending` → `skipped`. The withdrawal exists
   * because it is what keeps this method *correct for any caller*: passing an empty
   * `skips` means "nothing is missing", and honouring that is the difference between a
   * row that describes the stored body and one that contradicts it. It is deliberately
   * not deleted as dead code — deleting it would make the method's stated contract a
   * lie. Retrying a skipped image is a separate decision that needs a re-fetch path.
   */
  function writeInlineSkips(
    emailId: string,
    attachments: readonly InboundAttachmentRef[],
    skips: readonly InlineSkipMarker[],
  ): void {
    const inlineIds = new Set(
      attachments.filter((attachment) => attachment.disposition === 'inline').map((a) => a.id),
    )
    const skippedIds = new Set(skips.map((skip) => skip.attachmentId))

    // Withdraw a marker only for an inline image this pass reconsidered and inlined.
    for (const id of inlineIds) {
      if (!skippedIds.has(id)) clearAttachmentSkip.run(emailId, id)
    }
    for (const skip of skips) {
      if (inlineIds.has(skip.attachmentId)) {
        markAttachmentSkipped.run(skip.reason, emailId, skip.attachmentId)
      }
    }
  }

  /**
   * The thread a local `message_id` belongs to, for `resolveThread`'s lookup.
   *
   * Deliberately does **not** exclude the row being written: a new row is not in
   * the table yet, and an existing row is only asked about when it is a `failed`
   * placeholder being repaired (see {@link MailRepository.saveInbound}).
   */
  function lookupThread(messageId: string): string | null {
    const row = threadLookupStatement.get(messageId) as { thread_id: string } | undefined
    return row?.thread_id ?? null
  }

  return {
    saveInbound(detail) {
      const timestamp = now().toISOString()
      const threading = threadingInputFromHeaders({
        headers: detail.headers,
        messageId: detail.messageId,
        resendEmailId: detail.resendEmailId,
      })
      const searchText = searchTextOf({ text: detail.text, html: detail.html })

      const result = database.transaction((): SaveResult => {
        const existing = findStatement.get(detail.resendEmailId) as EmailRow | undefined

        /**
         * B-04's ladder decides the thread **once**, when the row is first settled.
         *
         * Two separate rules are folded into this decision and they must not be
         * collapsed:
         *
         *  1. A row that is already archived keeps its `thread_id`. §6.1 allows a late
         *     original to fork the conversation, and rethreading a re-synced mail would
         *     silently move a conversation the user may be reading.
         *  2. The one exception is a `failed` placeholder: it was written without
         *     headers, so its thread was a guess rather than a decision. Repairing it
         *     is where the ladder is allowed to settle for an existing row.
         *
         * The kept value is read straight from the row rather than through a fabricated
         * `ThreadResolution`: nothing here resolved anything, and reporting a rung would
         * be an audit field that lies about how the id was chosen.
         */
        const settleThread = existing === undefined || existing.sync_status === 'failed'
        const threadId = settleThread
          ? resolveThread(threading, lookupThread).threadId
          : existing.thread_id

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
            threading.messageId,
            threading.inReplyTo,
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
          threading.messageId,
          threading.inReplyTo,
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

    applyInlineImages(input) {
      database.transaction((): void => {
        const existing = findStatement.get(input.resendEmailId) as EmailRow | undefined
        // A row that is not archived yet (or never will be) has no body to improve.
        if (existing === undefined || existing.sync_status !== 'complete') return

        // Only write when the inliner actually produced HTML. `null` in the input means
        // the mail has no HTML part, which is a fact about the mail, not a new body.
        if (input.html !== null) updateHtmlBody.run(input.html, input.resendEmailId)

        // `resend_email_id` is unique per mail, so the row id is the attachment scope.
        writeInlineSkips(existing.id, input.attachments, input.skipped)
      })()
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
        const bareOwnId = bareMessageId(summary.messageId)
        insertStatement.run(
          id,
          summary.resendEmailId,
          // A placeholder has no headers, so the ladder cannot merge it yet. It gets
          // the two "start a thread" rungs and is re-resolved when the body arrives.
          bareOwnId ?? summary.resendEmailId,
          summary.from,
          summary.subject,
          null,
          null,
          '',
          null,
          bareOwnId,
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

    isPermanentlyDeleted(resendEmailId) {
      return tombstone.get(resendEmailId) !== undefined
    },

    knownIds() {
      const rows = database
        .prepare(`SELECT resend_email_id FROM received_emails WHERE sync_status IN ('complete','partial')
                  UNION SELECT resend_email_id FROM deleted_email_tombstones`)
        .all() as { resend_email_id: string }[]
      return new Set(rows.map((row) => row.resend_email_id))
    },

    setFlags(input) {
      if (input.isRead === undefined && input.isStarred === undefined && input.isArchived === undefined) {
        // An argument problem, so §8's `INVALID_ARGUMENT` is the right code: the caller sent a
        // request with nothing in it.
        throw new AppErrorException('INVALID_ARGUMENT', 'setFlags needs at least one flag to change')
      }

      try {
        const result = setFlagsStatement.run({
          id: input.id,
          // `null`, not `undefined`: better-sqlite3 refuses an undefined named parameter,
          // and `null` is exactly what `COALESCE` treats as "leave it".
          isRead: input.isRead === undefined ? null : input.isRead ? 1 : 0,
          isStarred: input.isStarred === undefined ? null : input.isStarred ? 1 : 0,
          isArchived: input.isArchived === undefined ? null : input.isArchived ? 1 : 0,
        })
        if (result.changes === 0) {
          // A missing row is *not* an argument error: the id was well-formed, the caller's list
          // was simply stale (a poll removed the row, or another window trashed it). §8 scopes
          // `INVALID_ARGUMENT` to "IPC 入参未通过 Zod", so reusing it here would send the
          // renderer down the "your input was wrong" copy for a request that was fine.
          //
          // `RECEIVE_FAILED` is the closest honest code: §8 renders it as "这封信的内容没同步
          // 下来，可以重试", which is exactly the situation — the mail is not in the archive, so
          // reading or flagging it can be retried once a sync brings it in.
          throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${input.id}`)
        }
      } catch (error) {
        if (error instanceof AppErrorException) throw error
        // §8 maps `DATABASE_ERROR` to a dialog with the log path, and the renderer's
        // rollback reports that code. Anything else would roll back without saying why.
        //
        // The message is deliberately generic. `setFlags` has no logger of its own, but the
        // IPC router logs every handler failure with the thrown error attached, so the
        // SQLite detail lands in `logs/application.log` — where §8's copy already points —
        // and never in the renderer, which is the one place it would be both useless and
        // out of place.
        throw new AppErrorException('DATABASE_ERROR', 'Could not update the mail flags')
      }
    },

    softDelete(id) {
      try {
        const result = softDeleteStatement.run(now().toISOString(), id)
        if (result.changes === 0) {
          throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${id}`)
        }
      } catch (error) {
        if (error instanceof AppErrorException) throw error
        throw new AppErrorException('DATABASE_ERROR', 'Could not move the mail to trash')
      }
    },

    restore(id) {
      try {
        const result = restoreStatement.run(id)
        if (result.changes === 0) {
          throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${id}`)
        }
      } catch (error) {
        if (error instanceof AppErrorException) throw error
        throw new AppErrorException('DATABASE_ERROR', 'Could not restore the mail from trash')
      }
    },

    permanentDelete(id) {
      try {
        return database.transaction(() => {
          database.prepare(
            `INSERT OR IGNORE INTO deleted_email_tombstones (resend_email_id, deleted_at)
             SELECT resend_email_id, ? FROM received_emails WHERE id = ?`,
          ).run(now().toISOString(), id)
          const attachmentPaths = database.prepare(
            "SELECT local_path FROM attachments WHERE email_id = ? AND local_path <> ''",
          ).pluck().all(id) as string[]
          const { changes } = database.prepare('DELETE FROM received_emails WHERE id = ?').run(id)
          if (!changes) throw new AppErrorException('RECEIVE_FAILED', `Mail not in the archive: ${id}`)
          return { deletedCount: changes, attachmentPaths }
        })()
      } catch (error) {
        if (error instanceof AppErrorException) throw error
        throw new AppErrorException('DATABASE_ERROR', 'Could not permanently delete mail')
      }
    },

    emptyTrash() {
      try {
        const outcome = database.transaction(() => {
          database.prepare(
            `INSERT OR IGNORE INTO deleted_email_tombstones (resend_email_id, deleted_at)
             SELECT resend_email_id, ? FROM received_emails WHERE deleted_at IS NOT NULL`,
          ).run(now().toISOString())
          const rows = trashedAttachmentPathsStatement.all() as { local_path: string }[]
          const attachmentPaths = rows.map((row) => row.local_path)
          const result = emptyTrashStatement.run()
          return { deletedCount: result.changes, attachmentPaths }
        })()
        if (outcome.deletedCount > 0) {
          try {
            database.exec('VACUUM')
          } catch (error) {
            options.warn?.(error)
          }
        }
        return outcome
      } catch (error) {
        if (error instanceof AppErrorException) throw error
        throw new AppErrorException('DATABASE_ERROR', 'Could not empty trash')
      }
    },
  }
}
