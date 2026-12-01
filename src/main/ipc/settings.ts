import { AppErrorException } from '../../shared/errors'
import type {
  AppSettings,
  PickSoundResult,
  SoundDataResult,
} from '../../shared/schemas/settings'
import type { SettingsStore } from '../settings'
import { readSoundFile, validateSoundFile } from '../sound'
import type { IpcHandlerMap } from './registry'

/**
 * The four `settings.*` channels (`docs/v1-scope.md` §5).
 *
 * Thin on purpose: the router validates the payload's shape (Zod) and the store owns
 * the clamp and the defaults, so nothing about a setting's meaning lives here. What
 * this module does add is the ordering the contract requires: `settings.set` answers
 * with the **whole** settings object, read back *after* the write, so the renderer
 * never has to merge a patch into its own copy and then disagree with the main
 * process about what a clamped field ended up being.
 *
 * `settings.pickSound` and `settings.soundData` keep the filesystem path strictly inside
 * the main process: the renderer only receives `{ filename }` or `{ mime, dataUri }`.
 */
export interface SettingsHandlerDeps {
  store: SettingsStore
  pickSoundFile?: () => Promise<string | null>
}

/** Creates the IPC handler map for `settings.*` channels. */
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

    'settings.pickSound': async (): Promise<PickSoundResult | null> => {
      if (deps.pickSoundFile === undefined) return null
      const chosenPath = await deps.pickSoundFile()
      if (chosenPath === null) return null

      const validated = await validateSoundFile(chosenPath)
      if (validated === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '所选音频文件不可用或超出 5 MB 限制。')
      }

      store.setSoundPath(chosenPath)
      return { filename: validated.filename }
    },

    'settings.soundData': async (): Promise<SoundDataResult | null> => {
      const soundPath = store.getSoundPath()
      if (soundPath === null) return null
      return readSoundFile(soundPath)
    },
  }
}
