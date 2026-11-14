import type { AppSettings } from '../../shared/schemas/settings'
import type { SettingsStore } from '../settings'
import type { IpcHandlerMap } from './registry'

/**
 * The two `settings.*` channels (`docs/v1-scope.md` §5).
 *
 * Thin on purpose: the router validates the payload's shape (Zod) and the store owns
 * the clamp and the defaults, so nothing about a setting's meaning lives here. What
 * this module does add is the ordering the contract requires: `settings.set` answers
 * with the **whole** settings object, read back *after* the write, so the renderer
 * never has to merge a patch into its own copy and then disagree with the main
 * process about what a clamped field ended up being.
 */
export interface SettingsHandlerDeps {
  store: SettingsStore
}

export function createSettingsHandlers(deps: SettingsHandlerDeps): IpcHandlerMap {
  const { store } = deps

  return {
    'settings.get': (): AppSettings => store.get(),

    'settings.set': (input): AppSettings => {
      const { patch } = input as { patch: Partial<AppSettings> }
      // `set` returns the post-write state, so the clamped value is what the caller
      // sees — not the value it asked for.
      return store.set(patch)
    },
  }
}
