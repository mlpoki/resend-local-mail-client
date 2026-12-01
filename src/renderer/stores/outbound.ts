import { ref } from 'vue'
import type { AppErrorCode } from '../../shared/errors'
import type { OutboundUnknownDecision } from '../../shared/schemas/outbound'
import type { OutboundEmail, OutboundListPage } from '../../shared/schemas/outbound-types'
import { IpcFailure, callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { useRuntimeAlert } from './runtime-alert'

const rows = ref<OutboundEmail[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const loaded = ref(false)
const error = ref<{ code: AppErrorCode; message: string } | null>(null)
const resolvingId = ref<string | null>(null)
const resolveError = ref<string | null>(null)

function toError(failure: unknown): { code: AppErrorCode; message: string } {
  if (failure instanceof IpcFailure) return { code: failure.code, message: failure.message }
  return {
    code: 'UNKNOWN_ERROR',
    message: failure instanceof Error ? failure.message : String(failure),
  }
}

async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const page = await callIpc<OutboundListPage>(() => bridge().outbound.list({}))
    rows.value = page.rows
    nextCursor.value = page.nextCursor
    loaded.value = true
    error.value = null
  } catch (failure) {
    error.value = toError(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
  } finally {
    loading.value = false
  }
}

async function loadMore(): Promise<void> {
  if (!window.api || nextCursor.value === null || loadingMore.value) return
  loadingMore.value = true
  try {
    const page = await callIpc<OutboundListPage>(() =>
      bridge().outbound.list({ cursor: nextCursor.value ?? undefined }),
    )
    rows.value = [...rows.value, ...page.rows]
    nextCursor.value = page.nextCursor
  } catch (failure) {
    error.value = toError(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
  } finally {
    loadingMore.value = false
  }
}

async function resolveUnknown(
  id: string,
  decision: OutboundUnknownDecision,
): Promise<boolean> {
  resolveError.value = null
  resolvingId.value = id
  try {
    await callIpc<void>(() =>
      bridge().outbound.resolveUnknown({ id, decision, confirmed: true }),
    )
    await refresh()
    return true
  } catch (failure) {
    resolveError.value = describeFailure(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
    return false
  } finally {
    resolvingId.value = null
  }
}

export interface OutboundState {
  readonly rows: Readonly<typeof rows>
  readonly nextCursor: Readonly<typeof nextCursor>
  readonly loading: Readonly<typeof loading>
  readonly loadingMore: Readonly<typeof loadingMore>
  readonly loaded: Readonly<typeof loaded>
  readonly error: Readonly<typeof error>
  readonly resolvingId: Readonly<typeof resolvingId>
  readonly resolveError: Readonly<typeof resolveError>
  refresh(): Promise<void>
  loadMore(): Promise<void>
  resolveUnknown(id: string, decision: OutboundUnknownDecision): Promise<boolean>
}

const state: OutboundState = {
  rows,
  nextCursor,
  loading,
  loadingMore,
  loaded,
  error,
  resolvingId,
  resolveError,
  refresh,
  loadMore,
  resolveUnknown,
}

export function useOutbound(): OutboundState {
  return state
}

export function resetOutboundStore(): void {
  rows.value = []
  nextCursor.value = null
  loading.value = false
  loadingMore.value = false
  loaded.value = false
  error.value = null
  resolvingId.value = null
  resolveError.value = null
}
