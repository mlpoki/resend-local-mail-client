import { ref } from 'vue'
import { IpcFailure, callIpc } from '../lib/api'
import { useRuntimeAlert } from './runtime-alert'
import type { CredentialSetResult, CredentialStatus } from '../../shared/schemas/credential'

/**
 * Credential state for the whole renderer.
 *
 * One module-level instance, because the shell is a single window: onboarding,
 * the inbox guide bar and the masthead badge must all agree on one flag, and a
 * second copy would let them disagree after `clear`.
 *
 * It deliberately holds only `{ configured }`. The key itself never enters the
 * renderer (`docs/v1-scope.md` §7.1), so there is nothing here to accidentally
 * render, log or put into a devtools snapshot.
 */
const configured = ref(false)
const loading = ref(true)
let started: Promise<void> | null = null

function bridge(): NonNullable<Window['api']> {
  const api = window.api
  if (!api) throw new Error('IPC bridge is unavailable')
  return api
}

/**
 * Reads the flag from the main process.
 *
 * A failed read must not wedge the shell on the loading state and must not
 * invent a credential that may not exist, so the last known value is kept and
 * the caller surfaces its own error.
 */
async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  try {
    const status = await callIpc<CredentialStatus>(() => bridge().credential.status())
    configured.value = status.configured
  } catch {
    // Intentionally ignored: see the comment above.
  } finally {
    loading.value = false
  }
}

async function save(apiKey: string): Promise<void> {
  try {
    // The reply is not trusted for the flag: re-reading keeps the UI equal to
    // what is actually stored.
    await callIpc<CredentialSetResult>(() => bridge().credential.set({ apiKey }))
  } catch (error) {
    // A key that the API rejects is exactly the runtime invalidation the banner
    // exists for, so raise it here and let the form show its inline copy too.
    if (error instanceof IpcFailure) useRuntimeAlert().raise(error.code, error.message)
    throw error
  }
  // A successful save proves the key works right now, so clear any stale
  // invalidation banner from an earlier, now-replaced key.
  useRuntimeAlert().dismiss()
  await refresh()
}

async function clear(): Promise<void> {
  await callIpc<void>(() => bridge().credential.clear())
  await refresh()
}

export interface CredentialState {
  readonly configured: Readonly<typeof configured>
  readonly loading: Readonly<typeof loading>
  refresh(): Promise<void>
  save(apiKey: string): Promise<void>
  clear(): Promise<void>
}

/**
 * Returns the shared credential state, loading it once per renderer session.
 * Components can call this freely; only the first call performs the IPC round
 * trip, later calls reuse it.
 */
export function useCredentials(): CredentialState {
  if (started === null) started = refresh()
  return { configured, loading, refresh, save, clear }
}
