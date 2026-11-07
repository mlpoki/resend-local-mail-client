import type { CredentialStatus, CredentialStore } from '../credentials'
import type { ApiKeyProbe } from '../resend/api-key-probe'
import type { IpcHandlerMap } from './registry'

export type { ApiKeyProbe }

/**
 * The three credential channels from `docs/v1-scope.md` §5.
 *
 * The key travels renderer → main exactly once, on `credential.set`, and only a
 * boolean comes back. Nothing on this path logs or echoes the payload: the
 * handler never passes the raw input to the logger, and the router only logs
 * failing field paths.
 */
export interface CredentialHandlerDeps {
  store: CredentialStore
  probe: ApiKeyProbe
}

export function createCredentialHandlers(deps: CredentialHandlerDeps): IpcHandlerMap {
  const { store, probe } = deps

  return {
    'credential.status': (): Promise<CredentialStatus> => store.status(),

    'credential.clear': (): void => {
      store.clear()
    },

    'credential.set': async (input): Promise<{ verified: boolean }> => {
      // The router has already validated the shape; this narrows the type.
      const { apiKey } = input as { apiKey: string }
      // Verify first: a rejected key must not overwrite a working one, so the
      // store is only touched after the API has accepted the replacement.
      await probe.verify(apiKey)
      await store.save(apiKey)
      return { verified: true }
    },
  }
}
