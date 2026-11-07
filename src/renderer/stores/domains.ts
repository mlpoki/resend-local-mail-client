import { computed, ref } from 'vue'
import { IpcFailure, callIpc, describeFailure } from '../lib/api'
import { useRuntimeAlert } from './runtime-alert'
import type { AppErrorCode } from '../../shared/errors'
import type { Domain } from '../../shared/schemas/domain-types'

/**
 * Domain state for the renderer.
 *
 * One module-level instance, like the credential store: the domain page and the
 * inbox guide bar must agree on whether a receiving channel exists, and two
 * copies would let them disagree after a refresh.
 *
 * Everything here is derived from what the main process returned. In particular
 * `hasReceivingChannel` reads `canReceive`, which the main process mapped from
 * `capabilities.receiving` (A-09). It is deliberately **not** derived from
 * `records` or from an empty mail list: a domain can have DNS records and still
 * not be able to receive, and A-10 forbids presenting that as "暂无来信".
 */

/** The outcome of an action, so a caller can react without catching. */
export type ActionOutcome =
  | { ok: true; domain?: Domain }
  | { ok: false }

const domains = ref<Domain[]>([])
const loading = ref(false)
/** True once a list has succeeded, so "empty" can be told apart from "unknown". */
const loaded = ref(false)
const error = ref<{ code: AppErrorCode; message: string } | null>(null)
const createError = ref<string | null>(null)
/**
 * The failure from the last verify attempt, and *which* domain it belongs to.
 *
 * Both pieces are needed: a single global message would be shown next to whichever
 * row happens to be expanded, which is how a failure on domain A appears to be a
 * failure on domain B. `verifyError` alone is kept for callers that only need the
 * text (the outcome type), `verifyErrorFor` is what the page renders next to.
 */
const verifyError = ref<string | null>(null)
const verifyErrorDomain = ref<string | null>(null)
const verifyingId = ref<string | null>(null)

/**
 * `null` means "not known yet" — no successful list has happened, or the last
 * attempt failed. It is distinct from `false`, which means "a list succeeded and
 * no domain can receive".
 *
 * The `loaded` flag is what separates the two. Without it, an empty `domains`
 * array is ambiguous: it is both "the account has no domains" and "nothing has
 * been fetched yet", and only one of those justifies telling the user their
 * inbox has no channel.
 */
const hasReceivingChannel = computed<boolean | null>(() => {
  if (!loaded.value) return null
  return domains.value.some((domain) => domain.canReceive)
})

function bridge(): NonNullable<Window['api']> {
  const api = window.api
  if (!api) throw new Error('IPC bridge is unavailable')
  return api
}

/** Merges one domain into the list, replacing the row with the same Resend id. */
function upsert(domain: Domain): void {
  const index = domains.value.findIndex((item) => item.resendDomainId === domain.resendDomainId)
  if (index === -1) {
    domains.value = [...domains.value, domain]
    return
  }
  const next = [...domains.value]
  next[index] = domain
  domains.value = next
}

/**
 * Reads the domain list from the main process.
 *
 * A failed refresh keeps the last good list: blanking the table would read as
 * "you have no domains", which is the opposite of what happened.
 */
async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const listed = await callIpc<Domain[]>(() => bridge().domain.list())
    domains.value = listed
    loaded.value = true
    error.value = null
  } catch (failure) {
    error.value = toError(failure)
    // A revoked key belongs in the shell banner, not only in this page's footer.
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
  } finally {
    loading.value = false
  }
}

/** Creates a domain. Returns the outcome so the form can decide what to show. */
async function create(domainName: string): Promise<ActionOutcome> {
  createError.value = null
  try {
    const created = await callIpc<Domain>(() => bridge().domain.create({ domainName }))
    upsert(created)
    // Returning the domain saves the caller from searching the list by name —
    // which would repeat the lower-casing the main process already did, and could
    // match the wrong row when two names differ only by case in the input.
    return { ok: true, domain: created }
  } catch (failure) {
    // A-10: show Resend's own words. `describeFailure` maps an error *code* to
    // copy, but a rejected domain name is a message only Resend can phrase, so
    // the main process's message wins when it has one.
    createError.value =
      failure instanceof IpcFailure && failure.message.length > 0
        ? failure.message
        : describeFailure(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    return { ok: false }
  }
}

/** Asks Resend to re-check DNS and stores the post-request state. */
async function verify(id: string): Promise<ActionOutcome> {
  verifyError.value = null
  verifyErrorDomain.value = null
  verifyingId.value = id
  try {
    const verified = await callIpc<Domain>(() => bridge().domain.verify({ id }))
    upsert(verified)
    return { ok: true, domain: verified }
  } catch (failure) {
    verifyError.value =
      failure instanceof IpcFailure && failure.message.length > 0
        ? failure.message
        : describeFailure(failure)
    verifyErrorDomain.value = id
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    return { ok: false }
  } finally {
    verifyingId.value = null
  }
}

function toError(failure: unknown): { code: AppErrorCode; message: string } {
  if (failure instanceof IpcFailure) return { code: failure.code, message: failure.message }
  return {
    code: 'UNKNOWN_ERROR',
    message: failure instanceof Error ? failure.message : String(failure),
  }
}

function byId(id: string): Domain | null {
  return domains.value.find((domain) => domain.id === id) ?? null
}

export interface DomainState {
  readonly domains: Readonly<typeof domains>
  readonly loading: Readonly<typeof loading>
  readonly loaded: Readonly<typeof loaded>
  readonly error: Readonly<typeof error>
  readonly createError: Readonly<typeof createError>
  readonly verifyError: Readonly<typeof verifyError>
  /** The message for one domain, or null when its last attempt succeeded. */
  verifyErrorFor(id: string): string | null
  readonly verifyingId: Readonly<typeof verifyingId>
  readonly hasReceivingChannel: Readonly<typeof hasReceivingChannel>
  refresh(): Promise<void>
  create(domainName: string): Promise<ActionOutcome>
  verify(id: string): Promise<ActionOutcome>
  byId(id: string): Domain | null
}

const state: DomainState = {
  domains,
  loading,
  loaded,
  error,
  createError,
  verifyError,
  verifyErrorFor: (id: string) => (verifyErrorDomain.value === id ? verifyError.value : null),
  verifyingId,
  hasReceivingChannel,
  refresh,
  create,
  verify,
  byId,
}

export function useDomains(): DomainState {
  return state
}

/**
 * Drops all domain state.
 *
 * Module-level state is deliberate (one window, one list), so a test that asserts
 * on a clean slate needs a way to start from one.
 */
export function resetDomainStore(): void {
  domains.value = []
  loading.value = false
  loaded.value = false
  error.value = null
  createError.value = null
  verifyError.value = null
  verifyingId.value = null
}
