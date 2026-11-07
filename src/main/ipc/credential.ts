import type { CredentialStore } from '../credentials'
import { recordQuietly, type AuditEntry, type AuditWriter } from '../core/audit'
import type { Logger } from '../log'
import type { ApiKeyProbe } from '../resend/api-key-probe'
import type { CredentialSetInput, CredentialSetResult, CredentialStatus } from '../../shared/schemas/credential'
import type { IpcHandlerMap } from './registry'

export type { ApiKeyProbe }

/**
 * The three credential channels from `docs/v1-scope.md` §5.
 *
 * The key travels renderer → main exactly once, on `credential.set`, and only
 * `{ verified }` comes back. Nothing on this path logs or echoes the payload:
 * the handler never passes the raw input to the logger, and the router only logs
 * failing field paths. The audit row records the *action*, never the key
 * (`docs/v1-scope.md` §7.9 requires every write to land in `audit_logs`).
 */
export interface CredentialHandlerDeps {
  store: CredentialStore
  probe: ApiKeyProbe
  /** Writes `audit_logs` rows for set/clear. Optional so unit tests can omit it. */
  audit?: AuditWriter | undefined
  logger?: Logger | undefined
}

export function createCredentialHandlers(deps: CredentialHandlerDeps): IpcHandlerMap {
  const { store, probe, audit, logger } = deps

  /** Records the audit row, surfacing but not raising a write failure. */
  function auditAction(entry: AuditEntry): void {
    const failure = recordQuietly(audit, entry)
    if (failure !== null) {
      logger?.warn({
        module: 'audit',
        operation: entry.action,
        message: `Could not write the audit row: ${failure}`,
      })
    }
  }

  return {
    'credential.status': (): Promise<CredentialStatus> => store.status(),

    'credential.clear': (): void => {
      // A failed removal is still a write attempt on the credential file, so it
      // must leave a `failed` row (§7.9). Recording only the success path made a
      // lock or permission error invisible in the audit trail.
      try {
        store.clear()
      } catch (error) {
        auditAction({ action: 'credential.clear', actor: 'user', result: 'failed' })
        throw error
      }
      auditAction({ action: 'credential.clear', actor: 'user', result: 'ok' })
    },

    'credential.set': async (input): Promise<CredentialSetResult> => {
      // The router already validated the shape; this narrows without a cast.
      const { apiKey } = input as CredentialSetInput
      // Verify first: a rejected key must not overwrite a working one, so the
      // store is only touched after the API has accepted the replacement.
      try {
        await probe.verify(apiKey)
      } catch (error) {
        auditAction({ action: 'credential.set', actor: 'user', result: 'failed' })
        throw error
      }
      await store.save(apiKey)
      auditAction({ action: 'credential.set', actor: 'user', result: 'ok' })
      return { verified: true }
    },
  }
}
