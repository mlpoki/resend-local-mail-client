import { AppErrorException } from '../../shared/errors'
import { mapDomainFailure, type SdkFailureLike } from './domain-errors'
import { mapSendFailure } from './errors'
import { normaliseDisposition } from './disposition'
import { mapRecordStatus } from '../core/domain-status'
import type { DomainRecord } from '../../shared/schemas/domain-types'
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
 * In-memory provider for tests.
 *
 * It exists so business logic (the domain repository, the page's states) can be
 * exercised without the network, and it is held to the *same* contract suite as
 * the SDK adapter (`tests/resend/fake-provider.test.ts`). That is why it models
 * the awkward parts too — the list call that carries no records, the create that
 * only returns an MX when receiving was requested — rather than just the happy
 * path.
 *
 * Injected failures follow A-08: timeout, 429 and duplicate-ish results are
 * switches, not special-cased methods.
 *
 * **Errors are not re-implemented here.** `failNext` takes the API's own error
 * shape and runs it through the production `mapDomainFailure`. That is deliberate:
 * an earlier version had its own status-code table, so a duplicate domain mapped
 * to `AUTH_PERMISSION_DENIED` under test and `INVALID_ARGUMENT` in production, and
 * a page test asserted copy no user would ever see. The cost is that the fake
 * cannot independently disagree with the mapping — `tests/resend/failure-parity`
 * covers that by pinning the mapping against measured responses instead.
 */

/** One seeded domain. `records` may be omitted to model a record-less domain. */
export interface FakeDomainSeed {
  resendDomainId: string
  name: string
  status: string
  canSend?: boolean | undefined
  canReceive?: boolean | undefined
  region?: string | null | undefined
  createdAt?: string | null | undefined
  records?: FakeRecordSeed[] | undefined
}

export interface FakeRecordSeed {
  record: string
  type: string
  name: string
  value: string
  ttl?: string | null | undefined
  priority?: number | null | undefined
  rawStatus?: string | null | undefined
  routingPolicy?: string | null | undefined
}

export interface FakeProviderOptions {
  seed?: FakeDomainSeed[]
  /**
   * Mail the fake account has received, newest first.
   *
   * The fake does **not** sort: whoever writes the fixture decides the order, so a
   * test that depends on "newest first" (B-01's early stop) has to state it.
   */
  inbound?: FakeInboundSeed[]
  /** Fails `getInbound` for these ids only, modelling "one mail will not load". */
  failGetFor?: Record<string, FakeFailure> | undefined
  /**
   * Fails `listInbound` this many times before answering normally.
   *
   * A persistent failure (`count` larger than the caller's retry budget) is what
   * makes "three retries then give up" testable; a single-shot failure would be
   * absorbed by the first retry and prove nothing.
   */
  failListTimes?: { count: number; failure: FakeFailure } | undefined
  /**
   * The next single call fails, then the provider recovers.
   *
   * Shaped like the API's own error object and mapped through the *same*
   * `mapDomainFailure` the SDK adapter uses. That is deliberate: an earlier
   * version derived the code from `statusCode` alone, which made a duplicate
   * domain (403 `validation_error`) produce `AUTH_PERMISSION_DENIED` here and
   * `INVALID_ARGUMENT` in production — so a page test would have asserted the
   * wrong copy. One mapping function means the fake cannot disagree with reality.
   */
  failNext?: FakeFailure | undefined
  /** Every call takes this long before answering. */
  stallMs?: number | undefined
  /** Per-call bound; a stall longer than this rejects as `NETWORK_ERROR`. */
  timeoutMs?: number | undefined
  /** Makes `createDomain` answer with the id of an already-listed domain. */
  duplicateIds?: boolean | undefined
  /**
   * Queued outcomes for `sendEmail`, consumed in order. Once exhausted,
   * subsequent calls return an incrementing fake `resendEmailId`.
   */
  sendOutcomes?: Array<{ id: string } | { error: unknown }> | undefined
  /** Invoked whenever `sendEmail` is called, before outcome evaluation. */
  onSend?: ((input: SendEmailRequest) => void) | undefined
}

/** One attachment as the receiving detail embeds it (no download URL). */
export interface FakeAttachmentSeed {
  id: string
  filename: string | null
  size: number
  contentType: string
  contentId: string | null
  /**
   * Left absent, the fake derives it: a `content_id` means an inline image.
   *
   * That mirrors V-001 §4, where the API's `content_disposition` is a raw nullable
   * database string and the adapter has to normalise it. A fixture that always
   * supplied a literal would let a normalisation bug through.
   */
  disposition?: 'inline' | 'attachment' | null | undefined
}

/** One received mail in the fake account. */
export interface FakeInboundSeed {
  resendEmailId: string
  /** Defaults to a derived `<id@fake.test>`; threading tests override it. */
  messageId?: string | undefined
  from: string
  to?: string[] | undefined
  cc?: string[] | undefined
  bcc?: string[] | undefined
  subject?: string | undefined
  createdAt: string
  text?: string | null | undefined
  html?: string | null | undefined
  headers?: Record<string, string> | null | undefined
  /** Catch-all landing addresses; defaults to `to`, as the API's detail does. */
  receivedFor?: string[] | undefined
  attachments?: FakeAttachmentSeed[] | undefined
}

/** The API's error object shape, which is what the fake injects. */
export type FakeFailure = SdkFailureLike

/**
 * Maps an injected failure through the production mapping.
 *
 * The fake must not have its own opinion about what a status code means: the
 * contract suite runs both providers, and a page test using the fake has to see
 * the copy a real user would see.
 */
function failure(error: FakeFailure): AppErrorException {
  return mapDomainFailure(error)
}

function toRecord(seed: FakeRecordSeed): DomainRecord {
  const rawStatus = seed.rawStatus ?? 'not_started'
  return {
    record: seed.record,
    type: seed.type,
    name: seed.name,
    value: seed.value,
    ttl: seed.ttl ?? null,
    priority: seed.priority ?? null,
    status: mapRecordStatus(rawStatus),
    rawStatus,
    routingPolicy: seed.routingPolicy ?? null,
  }
}

/** The list row shape: everything the summary carries and nothing more. */
function toSummary(seed: FakeInboundSeed): InboundSummary {
  const to = seed.to ?? []
  return {
    resendEmailId: seed.resendEmailId,
    messageId: seed.messageId ?? `<${seed.resendEmailId}@fake.test>`,
    from: seed.from,
    to,
    cc: seed.cc ?? [],
    bcc: seed.bcc ?? [],
    subject: seed.subject ?? '',
    createdAt: seed.createdAt,
    attachmentCount: (seed.attachments ?? []).length,
  }
}

function toAttachmentRef(seed: FakeAttachmentSeed): InboundAttachmentRef {
  return {
    id: seed.id,
    filename: seed.filename,
    size: seed.size,
    contentType: seed.contentType,
    contentId: seed.contentId,
    disposition: normaliseDisposition(seed.disposition, seed.contentId),
  }
}

function toAttachmentDownload(seed: FakeAttachmentSeed, emailId: string): DownloadableAttachment {
  return {
    id: seed.id,
    filename: seed.filename,
    size: seed.size,
    contentType: seed.contentType,
    disposition: normaliseDisposition(seed.disposition, seed.contentId),
    // A fake URL: nothing downloads it, and it names no real host.
    downloadUrl: `https://fake.invalid/attachments/${emailId}/${seed.id}`,
    expiresAt: '2026-11-08T12:00:00.000Z',
  }
}

function toDetail(seed: FakeInboundSeed): InboundDetail {
  return {
    ...toSummary(seed),
    // The detail is where bodies live (V-001 §2). `?? null` rather than `''`, so a
    // mail with no HTML part stays distinguishable from one with an empty part.
    html: seed.html ?? null,
    text: seed.text ?? null,
    headers: seed.headers ?? null,
    receivedFor: seed.receivedFor ?? seed.to ?? [],
    attachments: (seed.attachments ?? []).map(toAttachmentRef),
    rawDownload: null,
  }
}

interface StoredDomain {
  seed: FakeDomainSeed
  records: DomainRecord[]
}

function toProviderDomain(stored: StoredDomain, withRecords: boolean): ProviderDomain {
  return {
    resendDomainId: stored.seed.resendDomainId,
    name: stored.seed.name,
    status: stored.seed.status,
    region: stored.seed.region ?? null,
    createdAt: stored.seed.createdAt ?? null,
    canSend: stored.seed.canSend ?? false,
    canReceive: stored.seed.canReceive ?? false,
    // `null` is the whole point: list does not carry records.
    records: withRecords ? stored.records.map((record) => ({ ...record })) : null,
  }
}

export function createFakeProvider(
  options: FakeProviderOptions = {},
): DomainProvider & InboundProvider & OutboundProvider {
  const domains: StoredDomain[] = (options.seed ?? []).map((seed) => ({
    seed,
    records: (seed.records ?? []).map(toRecord),
  }))

  const inbound: FakeInboundSeed[] = [...(options.inbound ?? [])]

  let pendingFailure = options.failNext
  /** Remaining list failures, so a persistent error survives the retry budget. */
  let remainingListFailures = options.failListTimes?.count ?? 0
  /** Receiving MX is only present when the create asked for it (measured shape). */
  let createdCounter = 0
  let sentCounter = 0
  const sendOutcomes = [...(options.sendOutcomes ?? [])]
  const stallMs = options.stallMs ?? 0
  const timeoutMs = options.timeoutMs

  /** Applies the injected failures: a pending 429, then the stall/timeout pair. */
  async function beforeCall(): Promise<void> {
    if (pendingFailure !== undefined) {
      const failureOptions = pendingFailure
      pendingFailure = undefined
      throw failure(failureOptions)
    }

    if (stallMs <= 0) return

    if (timeoutMs !== undefined && stallMs > timeoutMs) {
      // Shaped like the SDK's own timeout path: a bounded wait that gives up.
      await new Promise((resolve) => setTimeout(resolve, timeoutMs))
      throw failure({
        statusCode: null,
        name: 'application_error',
        message: 'Resend 没有在限定时间内响应',
      })
    }
    await new Promise((resolve) => setTimeout(resolve, stallMs))
  }

  /** {@link beforeCall} plus the persistent list failure, when one is armed. */
  async function beforeList(): Promise<void> {
    await beforeCall()
    if (remainingListFailures > 0) {
      remainingListFailures -= 1
      throw failure(options.failListTimes?.failure ?? { statusCode: 500, message: 'list failed' })
    }
  }

  function findById(id: string): StoredDomain {
    const found = domains.find((domain) => domain.seed.resendDomainId === id)
    if (found === undefined) throw failure({ statusCode: 404, name: 'not_found', message: 'Domain not found' })
    return found
  }

  function findInbound(id: string): FakeInboundSeed {
    const found = inbound.find((mail) => mail.resendEmailId === id)
    if (found === undefined) {
      throw failure({ statusCode: 404, name: 'not_found', message: 'Email not found' })
    }
    return found
  }

  return {
    async listDomains() {
      await beforeCall()
      return domains.map((domain) => toProviderDomain(domain, false))
    },

    async createDomain(input: CreateDomainRequest) {
      await beforeCall()
      createdCounter += 1
      const id = options.duplicateIds ? 'rd-verified' : `rd-created-${createdCounter}`

      // Measured: creating with receiving enabled puts the Receiving MX in the
      // create response; without it the record is absent entirely.
      const records: FakeRecordSeed[] = [
        {
          record: 'DKIM',
          type: 'TXT',
          name: `resend._domainkey.${input.name}`,
          value: 'p=fixture-created',
          rawStatus: 'not_started',
        },
        {
          record: 'SPF',
          type: 'TXT',
          name: `send.${input.name}`,
          value: 'v=spf1 include:amazonses.com ~all',
          rawStatus: 'not_started',
        },
      ]
      if (input.receive) {
        records.push({
          record: 'Receiving',
          type: 'MX',
          name: input.name.split('.')[0] ?? input.name,
          value: 'receive.fixture.test',
          priority: 10,
          rawStatus: 'not_started',
        })
      }

      const seed: FakeDomainSeed = {
        resendDomainId: id,
        name: input.name,
        status: 'not_started',
        canSend: true,
        canReceive: input.receive,
      }
      const stored: StoredDomain = { seed, records: records.map(toRecord) }
      domains.push(stored)
      return toProviderDomain(stored, true)
    },

    async getDomain(id: string) {
      await beforeCall()
      return toProviderDomain(findById(id), true)
    },

    async verifyDomain(id: string) {
      await beforeCall()
      const stored = findById(id)
      return toProviderDomain(stored, true)
    },

    async listInbound(input: ListInboundInput): Promise<InboundPage> {
      await beforeList()

      // `after` is exclusive (V-001 §3): start at the id *after* the cursor. A
      // cursor the fake does not hold is treated as "start from the beginning",
      // which is the conservative reading and is what the real API's opaque
      // cursor cannot be reasoned about without a probe either.
      let start = 0
      if (input.after !== undefined && input.after !== null && input.after.length > 0) {
        const index = inbound.findIndex((mail) => mail.resendEmailId === input.after)
        start = index === -1 ? 0 : index + 1
      }

      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
      const slice = inbound.slice(start, start + limit)
      return {
        items: slice.map(toSummary),
        // Decided by whether anything remains, not by `slice.length < limit`: V-001
        // measured a last page that is exactly full.
        hasMore: start + limit < inbound.length,
      }
    },

    async getInbound(id: string, opts?: { htmlFormat?: 'data_uri' | 'cid' }) {
      await beforeCall()
      const injected = options.failGetFor?.[id]
      if (injected !== undefined) throw failure(injected)
      const detail = toDetail(findInbound(id))
      // The fake has no real HTML transformation, so the option is accepted and
      // ignored: modelling a difference without the bytes behind it would invent
      // behaviour the contract does not assert.
      void opts
      return detail
    },

    async listInboundAttachments(emailId: string): Promise<DownloadableAttachment[]> {
      await beforeCall()
      const mail = findInbound(emailId)
      return (mail.attachments ?? []).map((attachment) => toAttachmentDownload(attachment, emailId))
    },

    async getInboundAttachment(emailId: string, attachmentId: string) {
      await beforeCall()
      const mail = findInbound(emailId)
      const found = (mail.attachments ?? []).find((attachment) => attachment.id === attachmentId)
      if (found === undefined) {
        throw failure({ statusCode: 404, name: 'not_found', message: 'Attachment not found' })
      }
      return toAttachmentDownload(found, emailId)
    },

    async sendEmail(input: SendEmailRequest): Promise<SendEmailResponse> {
      options.onSend?.(input)

      if (stallMs > 0) {
        if (timeoutMs !== undefined && stallMs > timeoutMs) {
          await new Promise((resolve) => setTimeout(resolve, timeoutMs))
          throw mapSendFailure(
            Object.assign(new Error('Resend did not respond in time'), { name: 'AbortError' }),
          )
        }
        await new Promise((resolve) => setTimeout(resolve, stallMs))
      }

      const nextOutcome = sendOutcomes.shift()
      if (nextOutcome !== undefined) {
        if ('error' in nextOutcome) {
          throw mapSendFailure(nextOutcome.error)
        }
        return { resendEmailId: nextOutcome.id }
      }

      sentCounter += 1
      return { resendEmailId: `re_fake_sent_${sentCounter}` }
    },
  }
}
