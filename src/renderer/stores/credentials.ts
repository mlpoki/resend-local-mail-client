import { readonly, ref, type Ref } from 'vue'
import { callIpc } from '../lib/api'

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
export interface CredentialStatus {
  configured: boolean
}

export interface VerifiedReply {
  verified: boolean
}

const configured = ref(false)
const loading = ref(true)
let started: Promise<void> | null = null

function bridge(): NonNullable<Window['api']> {
  const api = window.api
  if (!api) throw new Error('IPC bridge is unavailable')
  return api
}

async function refresh(): Promise<void> {
  if (!window.api) {
    loading.value = false
    return
  }
  try {
    const status = await callIpc<CredentialStatus>(() => bridge().credential.status())
    configured.value = status.configured
  } catch {
    // A failed status read must not wedge the shell on the loading state, and
    // must not invent a credential that may not exist. Keep the last known
    // value and let the calling UI surface its own error.
  } finally {
    loading.value = false
  }
}

async function save(apiKey: string): Promise<void> {
  await callIpc<VerifiedReply>(() => bridge().credential.set({ apiKey }))
  // Re-read rather than trusting the reply: the flag must match what is stored.
  await refresh()
}

async function clear(): Promise<void> {
  await callIpc<void>(() => bridge().credential.clear())
  await refresh()
}

export interface CredentialState {
  configured: Readonly<Ref<boolean>>
  loading: Readonly<Ref<boolean>>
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
  return {
    configured: readonly(configured),
    loading: readonly(loading),
    refresh,
    save,
    clear,
  }
}
