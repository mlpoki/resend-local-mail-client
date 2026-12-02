import { computed, ref } from 'vue'
import { IpcFailure, callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { useRuntimeAlert } from './runtime-alert'
import type { AppErrorCode } from '../../shared/errors'
import type { SenderIdentity } from '../../shared/schemas/identity-types'

/**
 * Sender-identity state for the renderer.
 *
 * One module-level instance, like the credential and domain stores: the identity
 * page shows the list, and `reply.prepare`'s result (C-05) and the compose From
 * picker (C-06) will read the same rows. Two copies would let the page say "可用"
 * about an address the picker refuses.
 *
 * Three rules shape it, and each replaces a bug that would otherwise be invisible:
 *
 *  1. **`setDefault` replaces the whole list.** §5's return type is
 *     `SenderIdentity[]` because two rows change: one gains the flag, one loses it.
 *     Patching only the promoted row would leave the old default badged "默认" until
 *     the next refresh — the exact C-02 checkbox, failing silently.
 *  2. **`update` replaces one row and does not reorder.** The main process decides
 *     the order, and re-sorting here would let the page disagree with the query.
 *     C-02 asks for "列表即时更新", which is the row's new content, not a reshuffle.
 *  3. **A failed refresh keeps the last good list.** Blanking it reads as "you have
 *     no identities" — the opposite of what happened (the same rule as the domain
 *     store, for the same reason).
 */
export type ActionOutcome = { ok: true } | { ok: false }

const identities = ref<SenderIdentity[]>([])
const loading = ref(false)
/** True once a list has succeeded, so "empty" can be told apart from "unknown". */
const loaded = ref(false)
const error = ref<{ code: AppErrorCode; message: string } | null>(null)
/** Message from the last create attempt — the address field's inline error. */
const createError = ref<string | null>(null)
/** Message from the last update attempt, and which row it belongs to. */
const updateError = ref<string | null>(null)
const updateErrorId = ref<string | null>(null)
const updatingId = ref<string | null>(null)
const promotingId = ref<string | null>(null)
const deletingId = ref<string | null>(null)

async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    identities.value = await callIpc<SenderIdentity[]>(() => bridge().identity.list())
    loaded.value = true
    error.value = null
  } catch (failure) {
    error.value = toError(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
  } finally {
    loading.value = false
  }
}

async function create(input: {
  emailAddress: string
  displayName?: string
  replyTo?: string
  isDefault?: boolean
}): Promise<ActionOutcome> {
  createError.value = null
  try {
    await callIpc<SenderIdentity>(() => bridge().identity.create(input))
    // Re-read rather than splice the returned row in.
    //
    // `identity.create` returns one row, but a create can change **two**: when it is
    // the default, the old default loses its flag. Rebuilding that here meant copying
    // the query's ordering rule into the renderer — and a copy cannot stay correct.
    // `localeCompare` is ICU collation while the query's `ORDER BY` is SQLite BINARY,
    // so `_a@x` and `1a@x` sort differently and a row would visibly jump on the next
    // refresh. One extra round trip on a rare action buys the invariant that what is
    // on screen *is* what the query returns, with no second spelling of the rule.
    await refresh()
    return { ok: true }
  } catch (failure) {
    // A duplicate address and a rejected one are both phrased by the main process,
    // and its words are the only ones that name the address.
    createError.value =
      failure instanceof IpcFailure && failure.message.length > 0
        ? failure.message
        : describeFailure(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    return { ok: false }
  }
}

async function update(input: {
  id: string
  displayName?: string | null
  replyTo?: string | null
}): Promise<ActionOutcome> {
  updateError.value = null
  updateErrorId.value = null
  updatingId.value = input.id
  try {
    const updated = await callIpc<SenderIdentity>(() => bridge().identity.update(input))
    // In place: an edit cannot change anything the order depends on.
    identities.value = replaceRow(identities.value, updated)
    return { ok: true }
  } catch (failure) {
    updateError.value =
      failure instanceof IpcFailure && failure.message.length > 0
        ? failure.message
        : describeFailure(failure)
    updateErrorId.value = input.id
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    return { ok: false }
  } finally {
    updatingId.value = null
  }
}

async function setDefault(id: string): Promise<ActionOutcome> {
  promotingId.value = id
  try {
    // The whole list, because two rows change (`identity.setDefault`'s return type).
    identities.value = await callIpc<SenderIdentity[]>(() => bridge().identity.setDefault({ id }))
    return { ok: true }
  } catch (failure) {
    // No row-level error slot: the shell banner carries an auth failure, and a
    // 'not in the list' failure is fixed by a refresh, which the page offers.
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    error.value = toError(failure)
    return { ok: false }
  } finally {
    promotingId.value = null
  }
}

async function remove(id: string): Promise<ActionOutcome> {
  deletingId.value = id
  try {
    identities.value = await callIpc<SenderIdentity[]>(() => bridge().identity.delete({ id }))
    return { ok: true }
  } catch (failure) {
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    error.value = toError(failure)
    return { ok: false }
  } finally {
    deletingId.value = null
  }
}

/**
 * The query's order for a row the page already has, re-applied after an edit.
 *
 * Only `update` needs this, and only to keep one row in place: an edit never changes
 * `isDefault`, `usableForFrom` or the address, so the row cannot move. `create` and
 * `setDefault` both *do* change the order, and both re-read from the main process
 * instead of sorting here (see `create`).
 */
function replaceRow(rows: SenderIdentity[], updated: SenderIdentity): SenderIdentity[] {
  return rows.map((identity) => (identity.id === updated.id ? updated : identity))
}

function toError(failure: unknown): { code: AppErrorCode; message: string } {
  if (failure instanceof IpcFailure) return { code: failure.code, message: failure.message }
  return {
    code: 'UNKNOWN_ERROR',
    message: failure instanceof Error ? failure.message : String(failure),
  }
}

/** The default identity, or `null` — what C-05's third fallback will read. */
const defaultIdentity = computed<SenderIdentity | null>(
  () => identities.value.find((identity) => identity.isDefault) ?? null,
)

/** The rows a From control may offer, in list order. */
const selectableAsFrom = computed<SenderIdentity[]>(() =>
  identities.value.filter((identity) => identity.usableForFrom),
)

function byId(id: string): SenderIdentity | null {
  return identities.value.find((identity) => identity.id === id) ?? null
}

export interface IdentityState {
  readonly identities: Readonly<typeof identities>
  readonly loading: Readonly<typeof loading>
  readonly loaded: Readonly<typeof loaded>
  readonly error: Readonly<typeof error>
  readonly createError: Readonly<typeof createError>
  readonly updateError: Readonly<typeof updateError>
  /** The update message for one row, or null when its last attempt succeeded. */
  updateErrorFor(id: string): string | null
  readonly updatingId: Readonly<typeof updatingId>
  readonly promotingId: Readonly<typeof promotingId>
  readonly deletingId: Readonly<typeof deletingId>
  readonly defaultIdentity: Readonly<typeof defaultIdentity>
  readonly selectableAsFrom: Readonly<typeof selectableAsFrom>
  refresh(): Promise<void>
  create(input: {
    emailAddress: string
    displayName?: string
    replyTo?: string
    isDefault?: boolean
  }): Promise<ActionOutcome>
  update(input: { id: string; displayName?: string | null; replyTo?: string | null }): Promise<ActionOutcome>
  setDefault(id: string): Promise<ActionOutcome>
  remove(id: string): Promise<ActionOutcome>
  byId(id: string): SenderIdentity | null
}

const state: IdentityState = {
  identities,
  loading,
  loaded,
  error,
  createError,
  updateError,
  updateErrorFor: (id: string) => (updateErrorId.value === id ? updateError.value : null),
  updatingId,
  promotingId,
  deletingId,
  defaultIdentity,
  selectableAsFrom,
  refresh,
  create,
  update,
  setDefault,
  remove,
  byId,
}

export function useIdentities(): IdentityState {
  return state
}

/**
 * Drops all identity state.
 *
 * Module-level state is deliberate (one window, one list), so a test that asserts on
 * a clean slate needs a way to start from one.
 */
export function resetIdentityStore(): void {
  identities.value = []
  loading.value = false
  loaded.value = false
  error.value = null
  createError.value = null
  updateError.value = null
  updateErrorId.value = null
  updatingId.value = null
  promotingId.value = null
  deletingId.value = null
}
