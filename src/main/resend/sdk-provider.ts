import { Resend } from 'resend'
import { AppErrorException } from '../../shared/errors'
import { mapRecordStatus } from '../core/domain-status'
import type { DomainRecord } from '../../shared/schemas/domain-types'
import { mapDomainFailure } from './domain-errors'
import { mapSendFailure, SendProviderError } from './errors'
import { normaliseDisposition } from './disposition'
import type {
  CreateDomainRequest,
  DomainProvider,
  DownloadableAttachment,
  InboundAttachmentRef,
  InboundDetail,
  InboundPage,
  InboundProvider,
  InboundSummary,
  ListInboundInput,
  OutboundProvider,
  ProviderDomain,
  SendEmailRequest,
  SendEmailResponse,
} from './provider'

/**
 * The only module in the app that talks to the Resend domain API.
 *
 * A-08 asserts with a grep that `from 'resend'` appears nowhere outside
 * `src/main/resend/`; `tests/resend/provider-boundary.test.ts` enforces it.
 *
 * Three behaviours are worth stating because they were measured, not assumed
 * (`docs/spikes/domain-records.md`):
 *
 *  1. `domains.list` returns no `records`; only `create` / `get` do. The adapter
 *     reports `records: null` for a list so a refresh cannot erase the snapshot.
 *  2. `domains.create` only returns the Receiving MX when receiving was requested
 *     in the same call, so `receive` is mapped onto `capabilities.receiving`.
 *  3. The SDK **resolves** with an error object instead of rejecting, so every
 *     call is checked for `response.error` rather than wrapped in try/catch.
 */

/** How long any single domain call may take before it is a `NETWORK_ERROR`. */
export const DEFAULT_DOMAIN_TIMEOUT_MS = 15_000

/** Hard stop for the pagination loop, so a broken `has_more` cannot spin. */
const MAX_LIST_PAGES = 20
const PAGE_SIZE = 100

export interface SdkProviderOptions {
  apiKey: string
  /** Overrides {@link DEFAULT_DOMAIN_TIMEOUT_MS}; tests use a small value. */
  timeoutMs?: number
  /**
   * Overrides the API origin.
   *
   * The SDK reads this at construction, which makes it the honest seam for a
   * test: the contract suite points the *real* client at a local HTTP server and
   * therefore exercises real request building, real response parsing and real
   * abort handling. Swapping `globalThis.fetch` (the first attempt) would have
   * been a test-only branch in production code, and two concurrent calls could
   * have overwritten each other's transport.
   */
  baseUrl?: string
}

/**
 * The slice of an SDK domain the adapter reads.
 *
 * Declared structurally rather than imported: importing `Domain` from `resend`
 * here is fine (this file is inside the boundary), but the adapter also has to
 * read `records`, which lives on the create/get response types only. One local
 * shape keeps the mapping in one place.
 */
interface SdkDomainLike {
  id: string
  name: string
  status: string
  region?: string | null
  created_at?: string | null
  capabilities?: { sending?: string | null; receiving?: string | null } | null
  records?: ReadonlyArray<SdkRecordLike> | null
}

interface SdkRecordLike {
  record: string
  type: string
  name: string
  value: string
  ttl?: string | null
  priority?: number | null
  status: string
  routing_policy?: string | null
}

interface SdkFailure {
  statusCode?: number | null
  name?: string | null
  message?: string | null
}

// ------------------------------------------------------- receiving SDK shapes
//
// Declared structurally rather than imported, for the same reason as
// `SdkDomainLike`: the adapter reads a *subset* and the SDK's own unions are
// wider than what it needs. V-001 §2 also recorded fields the type definitions do
// not list (`authentication`, `html_format`), so nothing here may be a strict
// object type that would trip over an extra key.

interface SdkInboundSummaryLike {
  id: string
  to?: readonly string[] | null
  from: string
  created_at: string
  subject?: string | null
  cc?: readonly string[] | null
  bcc?: readonly string[] | null
  message_id?: string | null
  attachments?: readonly unknown[] | null
}

interface SdkInboundDetailLike extends SdkInboundSummaryLike {
  html?: string | null
  text?: string | null
  headers?: Record<string, string> | null
  received_for?: readonly string[] | null
  attachments?:
    | ReadonlyArray<{
        id: string
        filename?: string | null
        size?: number | null
        content_type?: string | null
        content_id?: string | null
        content_disposition?: string | null
      }>
    | null
  raw?: { download_url: string; expires_at: string } | null
}

interface SdkAttachmentLike {
  id: string
  filename?: string | null
  size?: number | null
  content_type?: string | null
  content_disposition?: string | null
  download_url: string
  expires_at: string
}

/** Throws a typed error for an SDK response that carries one. */
function assertOk<T>(response: { data: T | null; error: SdkFailure | null }): T {
  if (response.error !== null && response.error !== undefined) throw mapDomainFailure(response.error)
  if (response.data === null) {
    // The SDK's own typing allows a null body with no error; treat it as a
    // malformed response rather than returning an object full of undefined.
    throw new AppErrorException('UNKNOWN_ERROR', 'Resend 返回了空响应，请重试')
  }
  return response.data
}

function toRecord(record: SdkRecordLike): DomainRecord {
  return {
    record: record.record,
    type: record.type,
    name: record.name,
    value: record.value,
    ttl: record.ttl ?? null,
    priority: record.priority ?? null,
    status: mapRecordStatus(record.status),
    rawStatus: record.status,
    routingPolicy: record.routing_policy ?? null,
  }
}

function toProviderDomain(domain: SdkDomainLike): ProviderDomain {
  return {
    resendDomainId: domain.id,
    name: domain.name,
    status: domain.status,
    region: domain.region ?? null,
    createdAt: domain.created_at ?? null,
    // §A-09: capabilities are the only source for these two flags.
    canSend: domain.capabilities?.sending === 'enabled',
    canReceive: domain.capabilities?.receiving === 'enabled',
    // `null` when the response carried no record array at all, `[]` when it
    // carried an empty one. The repository depends on that difference.
    records: Array.isArray(domain.records) ? domain.records.map(toRecord) : null,
  }
}

function toStrings(value: readonly string[] | null | undefined): string[] {
  return Array.isArray(value) ? [...value] : []
}

function toSummary(mail: SdkInboundSummaryLike): InboundSummary {
  return {
    resendEmailId: mail.id,
    // V-001 §2: present on the list. The `headers` copy is not, which is why the
    // detail re-derives it rather than trusting a trimmed list row.
    messageId: mail.message_id ?? '',
    from: mail.from,
    to: toStrings(mail.to),
    cc: toStrings(mail.cc),
    bcc: toStrings(mail.bcc),
    subject: mail.subject ?? '',
    createdAt: mail.created_at,
    attachmentCount: Array.isArray(mail.attachments) ? mail.attachments.length : 0,
  }
}

function toAttachmentRef(attachment: {
  id: string
  filename?: string | null
  size?: number | null
  content_type?: string | null
  content_id?: string | null
  content_disposition?: string | null
}): InboundAttachmentRef {
  const contentId = attachment.content_id ?? null
  return {
    id: attachment.id,
    filename: attachment.filename ?? null,
    size: attachment.size ?? 0,
    contentType: attachment.content_type ?? 'application/octet-stream',
    contentId,
    disposition: normaliseDisposition(attachment.content_disposition, contentId),
  }
}

function toDetail(mail: SdkInboundDetailLike): InboundDetail {
  return {
    ...toSummary(mail),
    // `?? null`, never `?? ''`: an absent part and an empty part are different
    // facts, and the archive stores them differently.
    html: mail.html ?? null,
    text: mail.text ?? null,
    headers: mail.headers ?? null,
    receivedFor: toStrings(mail.received_for),
    attachments: Array.isArray(mail.attachments) ? mail.attachments.map(toAttachmentRef) : [],
    rawDownload:
      mail.raw === null || mail.raw === undefined
        ? null
        : { url: mail.raw.download_url, expiresAt: mail.raw.expires_at },
  }
}

function toDownloadable(attachment: SdkAttachmentLike): DownloadableAttachment {
  return {
    id: attachment.id,
    filename: attachment.filename ?? null,
    size: attachment.size ?? 0,
    contentType: attachment.content_type ?? 'application/octet-stream',
    disposition: normaliseDisposition(attachment.content_disposition, null),
    downloadUrl: attachment.download_url,
    expiresAt: attachment.expires_at,
  }
}

export function createSdkProvider(
  options: SdkProviderOptions,
): DomainProvider & InboundProvider & OutboundProvider {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DOMAIN_TIMEOUT_MS
  const baseUrl = options.baseUrl ?? process.env['RESEND_BASE_URL']
  const effectiveBaseUrl = (baseUrl ?? 'https://api.resend.com').replace(/\/$/, '')
  const client = new Resend(options.apiKey, baseUrl !== undefined ? { baseUrl } : {})

  /** Runs one SDK call under a bound, mapping a timeout via the caller's factory. */
  async function bounded<T>(
    run: (signal: AbortSignal) => Promise<T>,
    onTimeout: () => Error = () =>
      new AppErrorException(
        'NETWORK_ERROR',
        'Resend 没有在限定时间内响应，请检查网络后重试。',
      ),
  ): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        run(controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            // §8 lists 超时 under NETWORK_ERROR, and the domain page has no
            // cancel button: without a bound it would sit on "正在验证…" forever.
            reject(onTimeout())
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  return {
    async listDomains() {
      // The list endpoint has no `records`, and the caller wants every domain, so
      // the loop is internal. `after` is an exclusive cursor (V-001 §3).
      const collected: ProviderDomain[] = []
      let after: string | undefined
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const pagination = after === undefined ? { limit: PAGE_SIZE } : { limit: PAGE_SIZE, after }
        const response = await bounded((signal) =>
          client.domains.list(pagination, { signal }),
        )
        const data = assertOk(response)
        for (const domain of data.data) collected.push(toProviderDomain(domain as SdkDomainLike))
        if (!data.has_more) return collected
        const last = data.data[data.data.length - 1]
        if (last === undefined) return collected
        after = last.id
      }
      // A `has_more` that never clears is a server problem; returning a silently
      // truncated list would hide it, so say so instead.
      throw new AppErrorException(
        'UNKNOWN_ERROR',
        `Resend reported more than ${String(MAX_LIST_PAGES)} pages of domains`,
      )
    },

    async createDomain(input: CreateDomainRequest) {
      const response = await bounded((signal) =>
        client.domains.create(
          {
            name: input.name,
            // Receiving has to be asked for here, or the response carries no MX
            // record at all and the page has nothing to show.
            capabilities: {
              sending: 'enabled',
              receiving: input.receive ? 'enabled' : 'disabled',
            },
          },
          { signal },
        ),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },

    async getDomain(resendDomainId: string) {
      const response = await bounded((signal) =>
        client.domains.get(resendDomainId, { signal }),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },

    async verifyDomain(resendDomainId: string) {
      // `verify` answers with the id only, not the domain, so the post-request
      // state has to be read back. Verifying twice is safe (server-side
      // idempotent check), which issue 01 confirmed by calling it repeatedly
      // while DNS propagated.
      const verified = await bounded((signal) =>
        client.domains.verify(resendDomainId, { signal }),
      )
      assertOk(verified)
      const response = await bounded((signal) =>
        client.domains.get(resendDomainId, { signal }),
      )
      return toProviderDomain(assertOk(response) as SdkDomainLike)
    },

    // ---- receiving ------------------------------------------------------

    async listInbound(input: ListInboundInput): Promise<InboundPage> {
      // Built by condition, not by spreading an object with `undefined` values:
      // the SDK only appends a parameter that is `!== undefined`, but an explicit
      // `after: null` would still be sent as the string "null" by the query
      // builder. V-001 §3 measured that an absent cursor means "first page".
      const pagination: { limit?: number; after?: string } = {}
      if (input.limit !== undefined) pagination.limit = input.limit
      if (input.after !== undefined && input.after !== null && input.after.length > 0) {
        pagination.after = input.after
      }

      const response = await bounded((signal) =>
        client.emails.receiving.list(pagination, { signal }),
      )
      const page = assertOk(response) as {
        has_more: boolean
        data: SdkInboundSummaryLike[]
      }
      return {
        items: page.data.map(toSummary),
        // Exposed rather than inferred (V-001 §3: a last page can be exactly full).
        hasMore: page.has_more,
      }
    },

    async getInbound(resendEmailId: string, opts?: { htmlFormat?: 'data_uri' | 'cid' }) {
      const query = opts?.htmlFormat === undefined ? {} : { html_format: opts.htmlFormat }
      const response = await bounded((signal) =>
        client.emails.receiving.get(resendEmailId, query, { signal }),
      )
      return toDetail(assertOk(response) as SdkInboundDetailLike)
    },

    async listInboundAttachments(emailId: string) {
      // The endpoint paginates too. V-001 §4 recorded matching id sets on the
      // samples it saw, but a mail with more parts than one page must not silently
      // lose the rest, so the loop is here as well.
      const collected: DownloadableAttachment[] = []
      let after: string | undefined
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const pagination: { emailId: string; limit?: number; after?: string } = { emailId }
        if (after !== undefined) pagination.after = after
        const response = await bounded((signal) =>
          client.emails.receiving.attachments.list(pagination, { signal }),
        )
        const data = assertOk(response) as {
          has_more: boolean
          data: SdkAttachmentLike[]
        }
        for (const attachment of data.data) collected.push(toDownloadable(attachment))
        if (!data.has_more) return collected
        const last = data.data[data.data.length - 1]
        if (last === undefined) return collected
        after = last.id
      }
      throw new AppErrorException(
        'UNKNOWN_ERROR',
        `Resend reported more than ${String(MAX_LIST_PAGES)} pages of attachments`,
      )
    },

    async getInboundAttachment(emailId: string, attachmentId: string) {
      // The only place a usable `download_url` exists (V-001 §4), and it expires —
      // the caller re-calls this rather than treating expiry as terminal (V-008).
      const response = await bounded((signal) =>
        client.emails.receiving.attachments.get({ emailId, id: attachmentId }, { signal }),
      )
      return toDownloadable(assertOk(response) as SdkAttachmentLike)
    },

    // ---- outbound -------------------------------------------------------

    async sendEmail(input: SendEmailRequest): Promise<SendEmailResponse> {
      const payload = buildSdkSendPayload(input)
      // Resend's SDK catches all fetch failures internally and returns an opaque
      // `{ statusCode: null, message: 'Unable to fetch data...' }`, stripping
      // transport codes like `ECONNREFUSED` / `ENOTFOUND` needed by ADR-0004.
      // Calling `fetch` directly inside the provider boundary preserves `cause.code`.
      let response: Response
      try {
        response = await bounded(
          (signal) =>
            fetch(`${effectiveBaseUrl}/emails`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${options.apiKey}`,
                'Content-Type': 'application/json',
                'Idempotency-Key': input.idempotencyKey,
              },
              body: JSON.stringify(payload),
              signal,
            }),
          () =>
            new SendProviderError(
              'NETWORK_ERROR',
              'Resend 没有在限定时间内响应发送请求。',
              'unknown',
              null,
              'ETIMEDOUT',
            ),
        )
      } catch (error) {
        throw mapSendFailure(error)
      }

      let parsed: unknown = null
      try {
        const raw = await response.text()
        if (raw.length > 0) parsed = JSON.parse(raw)
      } catch {
        parsed = null
      }

      if (!response.ok) {
        const shape =
          typeof parsed === 'object' && parsed !== null ? (parsed as SdkFailure) : {}
        throw mapSendFailure({
          statusCode: typeof shape.statusCode === 'number' ? shape.statusCode : response.status,
          name: shape.name ?? null,
          message: shape.message ?? (response.statusText || null),
        })
      }

      const id =
        typeof parsed === 'object' && parsed !== null && 'id' in parsed
          ? (parsed as { id?: unknown }).id
          : undefined
      if (typeof id !== 'string' || id.length === 0) {
        throw new SendProviderError('UNKNOWN_ERROR', 'Resend 返回了空的发送响应', 'unknown')
      }
      return { resendEmailId: id }
    },
  }
}

function buildSdkSendPayload(input: SendEmailRequest) {
  const base = {
    from: input.from,
    to: input.to,
    subject: input.subject,
    ...(input.cc !== undefined && input.cc.length > 0 ? { cc: input.cc } : {}),
    ...(input.bcc !== undefined && input.bcc.length > 0 ? { bcc: input.bcc } : {}),
    ...(input.replyTo !== undefined ? { reply_to: input.replyTo } : {}),
    ...(input.headers !== undefined && Object.keys(input.headers).length > 0
      ? { headers: input.headers }
      : {}),
  }
  if (input.html !== undefined && input.text !== undefined) {
    return { ...base, html: input.html, text: input.text }
  }
  if (input.html !== undefined) {
    return { ...base, html: input.html }
  }
  return { ...base, text: input.text ?? '' }
}
