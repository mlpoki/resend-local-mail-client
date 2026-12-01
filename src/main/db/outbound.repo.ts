import { randomUUID } from 'node:crypto'
import { AppErrorException } from '../../shared/errors'
import {
  MANUAL_ACCEPTED_ERROR_CODE,
  OUTBOUND_STATUSES,
  RECIPIENT_KINDS,
  type OutboundEmail,
  type OutboundListPage,
  type OutboundStatus,
  type RecipientKind,
} from '../../shared/schemas/outbound-types'
import type { MailDatabase } from './index'

export interface OutboundRepositoryOptions {
  database: MailDatabase
  now?: () => Date
  newId?: () => string
}

export interface SaveOutboundDraftData {
  id?: string | undefined
  fromAddress: string
  fromDisplayName: string | null
  replyTo: string | null
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  htmlBody: string | null
  textBody: string | null
  inReplyTo: string | null
  references: string[]
  /** Optional override for tests / uniqueness assertions; defaults to `send:<id>`. */
  idempotencyKey?: string | undefined
}

export interface OutboundRepository {
  saveDraft(input: SaveOutboundDraftData): { id: string }
  findById(id: string): OutboundEmail | null
  claimForSending(id: string): OutboundEmail | null
  markAccepted(id: string, data: { resendEmailId: string; acceptedAt: string }): void
  markFailed(id: string, data: { errorCode: string; errorMessage: string }): void
  markUnknown(id: string, data: { errorCode: string; errorMessage: string }): void
  markManualAccepted(id: string, data: { acceptedAt: string }): boolean
  cloneForResend(sourceId: string): string
  downgradeStaleSending(): string[]
  list(options?: { cursor?: string | undefined; limit?: number | undefined }): OutboundListPage
}

interface OutboundRow {
  rowid: number
  id: string
  resend_email_id: string | null
  from_address: string
  from_display_name: string | null
  reply_to: string | null
  subject: string
  html_body: string | null
  text_body: string | null
  status: string
  idempotency_key: string
  error_code: string | null
  error_message: string | null
  in_reply_to: string | null
  references_json: string | null
  created_at: string
  accepted_at: string | null
  delivered_at: string | null
  deleted_at: string | null
}

interface RecipientRow {
  outbound_id: string
  address: string
  kind: string
}

interface OutboundCursorPayload {
  v: 1
  t: string
  r: number
}

const DEFAULT_LIST_LIMIT = 50

const SELECT_OUTBOUND_COLUMNS = `
  SELECT rowid, id, resend_email_id, from_address, from_display_name, reply_to,
         subject, html_body, text_body, status, idempotency_key,
         error_code, error_message, in_reply_to, references_json,
         created_at, accepted_at, delivered_at, deleted_at
  FROM outbound_emails
`

function readStatus(raw: string): OutboundStatus {
  return (OUTBOUND_STATUSES as readonly string[]).includes(raw)
    ? (raw as OutboundStatus)
    : 'unknown'
}

function parseReferences(raw: string | null): string[] {
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : []
  } catch {
    return []
  }
}

function normaliseRecipients(addresses: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of addresses) {
    const clean = raw.trim().toLowerCase()
    if (clean.length === 0 || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
  }
  return result
}

function encodeOutboundCursor(createdAt: string, rowid: number): string {
  const payload: OutboundCursorPayload = { v: 1, t: createdAt, r: rowid }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeOutboundCursor(raw: string): { createdAt: string; rowid: number } {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new AppErrorException('INVALID_ARGUMENT', 'Invalid outbound list cursor')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new AppErrorException('INVALID_ARGUMENT', 'Invalid outbound list cursor')
  }
  const record = parsed as Record<string, unknown>
  if (
    record['v'] !== 1 ||
    typeof record['t'] !== 'string' ||
    record['t'].length === 0 ||
    typeof record['r'] !== 'number' ||
    !Number.isSafeInteger(record['r']) ||
    record['r'] < 0
  ) {
    throw new AppErrorException('INVALID_ARGUMENT', 'Invalid outbound list cursor')
  }
  return { createdAt: record['t'], rowid: record['r'] }
}

function isIdempotencyKeyConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    message.includes('outbound_emails.idempotency_key')
  ) || message.includes('UNIQUE constraint failed: outbound_emails.idempotency_key')
}

export function createOutboundRepository(
  options: OutboundRepositoryOptions,
): OutboundRepository {
  const { database } = options
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? (() => randomUUID())

  function loadRecipientsForIds(
    ids: readonly string[],
  ): Map<string, Record<RecipientKind, string[]>> {
    const map = new Map<string, Record<RecipientKind, string[]>>()
    for (const id of ids) {
      map.set(id, { to: [], cc: [], bcc: [] })
    }
    if (ids.length === 0) return map

    const placeholders = ids.map(() => '?').join(', ')
    const rows = database
      .prepare(
        `SELECT outbound_id, address, kind
         FROM outbound_recipients
         WHERE outbound_id IN (${placeholders})
         ORDER BY rowid ASC`,
      )
      .all(...ids) as RecipientRow[]

    for (const row of rows) {
      const bucket = map.get(row.outbound_id)
      if (bucket === undefined) continue
      if ((RECIPIENT_KINDS as readonly string[]).includes(row.kind)) {
        bucket[row.kind as RecipientKind].push(row.address)
      }
    }
    return map
  }

  function toOutboundEmail(
    row: OutboundRow,
    recipients: Record<RecipientKind, string[]>,
  ): OutboundEmail {
    return {
      id: row.id,
      resendEmailId: row.resend_email_id,
      fromAddress: row.from_address,
      fromDisplayName: row.from_display_name,
      replyTo: row.reply_to,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: row.subject,
      htmlBody: row.html_body,
      textBody: row.text_body,
      status: readStatus(row.status),
      idempotencyKey: row.idempotency_key,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      inReplyTo: row.in_reply_to,
      references: parseReferences(row.references_json),
      createdAt: row.created_at,
      acceptedAt: row.accepted_at,
      deliveredAt: row.delivered_at,
    }
  }

  function insertRecipients(
    outboundId: string,
    lists: Record<RecipientKind, string[]>,
  ): void {
    const stmt = database.prepare(
      `INSERT INTO outbound_recipients (outbound_id, address, kind) VALUES (?, ?, ?)`,
    )
    for (const kind of RECIPIENT_KINDS) {
      for (const address of normaliseRecipients(lists[kind])) {
        stmt.run(outboundId, address, kind)
      }
    }
  }

  function findRowById(id: string): OutboundRow | null {
    const row = database
      .prepare(`${SELECT_OUTBOUND_COLUMNS} WHERE id = ? AND deleted_at IS NULL`)
      .get(id) as OutboundRow | undefined
    return row ?? null
  }

  function insertDraftRow(row: {
    id: string
    fromAddress: string
    fromDisplayName: string | null
    replyTo: string | null
    subject: string
    htmlBody: string | null
    textBody: string | null
    idempotencyKey: string
    inReplyTo: string | null
    referencesJson: string | null
    createdAt: string
  }): void {
    try {
      database
        .prepare(
          `INSERT INTO outbound_emails (
             id, resend_email_id, from_address, from_display_name, reply_to,
             subject, html_body, text_body, status, idempotency_key,
             error_code, error_message, in_reply_to, references_json,
             created_at, accepted_at, delivered_at, deleted_at
           )
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'draft', ?, NULL, NULL, ?, ?, ?, NULL, NULL, NULL)`,
        )
        .run(
          row.id,
          row.fromAddress,
          row.fromDisplayName,
          row.replyTo,
          row.subject,
          row.htmlBody,
          row.textBody,
          row.idempotencyKey,
          row.inReplyTo,
          row.referencesJson,
          row.createdAt,
        )
    } catch (error) {
      if (isIdempotencyKeyConflict(error)) {
        throw new AppErrorException('INVALID_ARGUMENT', '发送记录的幂等键发生冲突，请重试。')
      }
      throw error
    }
  }

  const saveDraftTx = database.transaction((input: SaveOutboundDraftData): { id: string } => {
    const referencesJson = input.references.length > 0 ? JSON.stringify(input.references) : null
    const recipients: Record<RecipientKind, string[]> = {
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
    }

    if (input.id !== undefined) {
      const existing = findRowById(input.id)
      if (existing === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '找不到对应的草稿，无法更新。')
      }
      if (existing.status !== 'draft') {
        throw new AppErrorException('INVALID_ARGUMENT', '只有草稿状态的记录才能继续修改。')
      }

      database
        .prepare(
          `UPDATE outbound_emails
           SET from_address = ?,
               from_display_name = ?,
               reply_to = ?,
               subject = ?,
               html_body = ?,
               text_body = ?,
               in_reply_to = ?,
               references_json = ?
           WHERE id = ? AND status = 'draft'`,
        )
        .run(
          input.fromAddress,
          input.fromDisplayName,
          input.replyTo,
          input.subject,
          input.htmlBody,
          input.textBody,
          input.inReplyTo,
          referencesJson,
          input.id,
        )

      database.prepare(`DELETE FROM outbound_recipients WHERE outbound_id = ?`).run(input.id)
      insertRecipients(input.id, recipients)
      return { id: input.id }
    }

    const id = newId()
    insertDraftRow({
      id,
      fromAddress: input.fromAddress,
      fromDisplayName: input.fromDisplayName,
      replyTo: input.replyTo,
      subject: input.subject,
      htmlBody: input.htmlBody,
      textBody: input.textBody,
      idempotencyKey: input.idempotencyKey ?? `send:${id}`,
      inReplyTo: input.inReplyTo,
      referencesJson,
      createdAt: now().toISOString(),
    })
    insertRecipients(id, recipients)
    return { id }
  })

  const cloneForResendTx = database.transaction((sourceId: string): string => {
    const source = findRowById(sourceId)
    if (source === null || source.status !== 'unknown') {
      throw new AppErrorException('INVALID_ARGUMENT', '只有状态未知的发送记录才能执行重发。')
    }

    const clonedId = newId()
    insertDraftRow({
      id: clonedId,
      fromAddress: source.from_address,
      fromDisplayName: source.from_display_name,
      replyTo: source.reply_to,
      subject: source.subject,
      htmlBody: source.html_body,
      textBody: source.text_body,
      idempotencyKey: `send:${clonedId}`,
      inReplyTo: source.in_reply_to,
      referencesJson: source.references_json,
      createdAt: now().toISOString(),
    })

    const recipients = loadRecipientsForIds([sourceId]).get(sourceId) ?? {
      to: [],
      cc: [],
      bcc: [],
    }
    insertRecipients(clonedId, recipients)
    return clonedId
  })

  const downgradeStaleSendingTx = database.transaction((): string[] => {
    const staleRows = database
      .prepare(`SELECT id FROM outbound_emails WHERE status = 'sending' AND deleted_at IS NULL`)
      .all() as Array<{ id: string }>
    if (staleRows.length === 0) return []

    database
      .prepare(
        `UPDATE outbound_emails
         SET status = 'unknown',
             error_code = 'NETWORK_ERROR',
             error_message = '应用上次在发送中途退出，无法确认 Resend 是否已接收这封邮件。'
         WHERE status = 'sending' AND deleted_at IS NULL`,
      )
      .run()

    return staleRows.map((row) => row.id)
  })

  return {
    saveDraft(input) {
      return saveDraftTx(input)
    },

    findById(id) {
      const row = findRowById(id)
      if (row === null) return null
      const recipients = loadRecipientsForIds([id]).get(id) ?? { to: [], cc: [], bcc: [] }
      return toOutboundEmail(row, recipients)
    },

    claimForSending(id) {
      const result = database
        .prepare(
          `UPDATE outbound_emails
           SET status = 'sending',
               error_code = NULL,
               error_message = NULL
           WHERE id = ? AND status = 'draft' AND deleted_at IS NULL`,
        )
        .run(id)
      if (result.changes !== 1) return null
      return this.findById(id)
    },

    markAccepted(id, data) {
      database
        .prepare(
          `UPDATE outbound_emails
           SET status = 'accepted',
               resend_email_id = ?,
               accepted_at = ?,
               error_code = NULL,
               error_message = NULL
           WHERE id = ?`,
        )
        .run(data.resendEmailId, data.acceptedAt, id)
    },

    markFailed(id, data) {
      database
        .prepare(
          `UPDATE outbound_emails
           SET status = 'failed',
               error_code = ?,
               error_message = ?
           WHERE id = ?`,
        )
        .run(data.errorCode, data.errorMessage, id)
    },

    markUnknown(id, data) {
      database
        .prepare(
          `UPDATE outbound_emails
           SET status = 'unknown',
               error_code = ?,
               error_message = ?
           WHERE id = ?`,
        )
        .run(data.errorCode, data.errorMessage, id)
    },

    markManualAccepted(id, data) {
      const result = database
        .prepare(
          `UPDATE outbound_emails
           SET status = 'accepted',
               resend_email_id = NULL,
               error_code = ?,
               error_message = NULL,
               accepted_at = ?
           WHERE id = ? AND status = 'unknown' AND deleted_at IS NULL`,
        )
        .run(MANUAL_ACCEPTED_ERROR_CODE, data.acceptedAt, id)
      return result.changes === 1
    },

    cloneForResend(sourceId) {
      return cloneForResendTx(sourceId)
    },

    downgradeStaleSending() {
      return downgradeStaleSendingTx()
    },

    list(listOptions = {}) {
      const limit = listOptions.limit ?? DEFAULT_LIST_LIMIT
      const cursor =
        listOptions.cursor !== undefined ? decodeOutboundCursor(listOptions.cursor) : null

      const rows = (
        cursor === null
          ? database
              .prepare(
                `${SELECT_OUTBOUND_COLUMNS}
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?`,
              )
              .all(limit + 1)
          : database
              .prepare(
                `${SELECT_OUTBOUND_COLUMNS}
                 WHERE deleted_at IS NULL
                   AND (created_at < ? OR (created_at = ? AND rowid < ?))
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?`,
              )
              .all(cursor.createdAt, cursor.createdAt, cursor.rowid, limit + 1)
      ) as OutboundRow[]

      const hasMore = rows.length > limit
      const pageRows = hasMore ? rows.slice(0, limit) : rows
      const recipientsById = loadRecipientsForIds(pageRows.map((r) => r.id))

      const items = pageRows.map((row) =>
        toOutboundEmail(row, recipientsById.get(row.id) ?? { to: [], cc: [], bcc: [] }),
      )

      const lastRow = pageRows[pageRows.length - 1]
      const nextCursor =
        hasMore && lastRow !== undefined
          ? encodeOutboundCursor(lastRow.created_at, lastRow.rowid)
          : null

      return { rows: items, nextCursor }
    },
  }
}
