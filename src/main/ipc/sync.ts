import type { SyncStatusReport } from '../../shared/schemas/sync'
import type { SyncService } from '../core/sync/service'
import type { IpcHandlerMap } from './registry'

/**
 * The two `sync.*` channels (`docs/v1-scope.md` §5).
 *
 * Both are one call into {@link SyncService}, so the manual button and the timer
 * cannot run different syncs or report different states. `sync.run` answers with the
 * counts §5 lists (`inserted`, `scanned`) plus what the runner had to say about the
 * round; `sync.status` answers the four-state report the status bar renders.
 *
 * No validation happens here: `syncRunInput` is a strict object, so a stray field is
 * refused by the router before this runs.
 */
export interface SyncHandlerDeps {
  service: SyncService
}

export function createSyncHandlers(deps: SyncHandlerDeps): IpcHandlerMap {
  const { service } = deps

  return {
    'sync.run': async (input) => {
      const { full } = input as { full?: boolean }
      const outcome = await service.run({ full: full === true })
      return {
        inserted: outcome.inserted,
        scanned: outcome.scanned,
        // Extras the status bar and the tests use; §5 lists the first two, and
        // adding fields to a response is not a contract break for a client that
        // reads by name.
        failed: outcome.failed,
        state: outcome.state,
        error: outcome.error,
      }
    },

    'sync.status': (): Promise<SyncStatusReport> => service.status(),
  }
}
