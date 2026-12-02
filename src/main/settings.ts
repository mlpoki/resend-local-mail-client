import { AppErrorException } from '../shared/errors'
import { DEFAULT_SETTINGS, clampSetting } from '../shared/settings'
import {
  appSettingsSchema,
  notifySoundSchema,
  type AppSettings,
} from '../shared/schemas/settings'
import type { MailDatabase } from './db'

/**
 * `settings` table access (A-14).
 *
 * Storage is one row per field (`key` TEXT PRIMARY KEY, `value` TEXT), with the
 * value stored as JSON. That shape is fixed by `docs/v1-scope.md` §4, so the
 * *decisions* all live here:
 *
 *  1. **Reads do not write.** The scheduler reads settings on every tick, so a
 *     read that materialised defaults would turn polling into disk writes. A
 *     missing row therefore answers the default without touching the file.
 *  2. **Clamp before storing, not on read.** `pollVisibleSeconds = 1` becomes 10
 *     *on the way in*, so what is on disk is always a legal value. Clamping on
 *     read would leave an illegal value behind that a later build could interpret
 *     differently.
 *  3. **A refused patch writes nothing.** A type error anywhere in the patch
 *     aborts the whole call: a partially applied patch is a settings object
 *     nobody asked for.
 *  4. **`notifySoundPath` is main-process-only.** It lives in the same table
 *     under a private key, never returned by `get()` and never accepted by `set()`.
 *
 * The store does not import `electron`; the database is passed in, so the rules
 * above are unit-testable.
 */

export interface SettingsStoreOptions {
  database: MailDatabase
}

export interface SettingsStore {
  /** The whole settings object, defaults filled in for absent rows. */
  get(): AppSettings
  /** Applies a partial update, clamping numeric fields, and returns the result. */
  set(patch: Partial<AppSettings>): AppSettings
  /**
   * Calls `listener` after every successful write.
   *
   * The scheduler needs this to make a changed interval take effect on the next
   * tick rather than at the next launch (B-13: "settings 改值后下一轮生效"). It is
   * a subscription rather than a polling loop so the store stays the only thing
   * that knows a write happened.
   */
  subscribe(listener: (settings: AppSettings) => void): () => void
  /** Reads the main-process-only custom notification sound path. */
  getSoundPath(): string | null
  /** Persists or clears the main-process-only custom notification sound path. */
  setSoundPath(filePath: string | null): void
}

const SOUND_PATH_KEY = 'notifySoundPath'

/** Field order used when writing, so the table's rows read in a stable order. */
const FIELDS = [
  'pollVisibleSeconds',
  'pollBackgroundSeconds',
  'syncOnLaunch',
  'dailyFullScan',
  'closeToTray',
  'launchOnStartup',
  'notifyOnNewMail',
  'notifyOnlyWhenHidden',
  'notifySound',
  'autoDownloadAttachments',
] as const satisfies readonly (keyof AppSettings)[]

/**
 * Reads one stored value.
 *
 * A row that cannot be parsed, or that has the wrong JSON type, falls back to the
 * default instead of throwing: a corrupt settings row must not make the app
 * unopenable, and the default is always a legal value.
 */
function readValue(raw: string | undefined, key: keyof AppSettings): unknown {
  if (raw === undefined) return DEFAULT_SETTINGS[key]
  try {
    const parsed: unknown = JSON.parse(raw)
    if (key === 'notifySound') {
      const sound = notifySoundSchema.safeParse(parsed)
      return sound.success ? sound.data : DEFAULT_SETTINGS.notifySound
    }
    if (typeof parsed !== typeof DEFAULT_SETTINGS[key]) return DEFAULT_SETTINGS[key]
    return parsed
  } catch {
    return DEFAULT_SETTINGS[key]
  }
}

export function createSettingsStore(options: SettingsStoreOptions): SettingsStore {
  const database = options.database
  const listeners = new Set<(settings: AppSettings) => void>()

  const readStatement = database.prepare('SELECT value FROM settings WHERE key = ?')
  const writeStatement = database.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  )
  const deleteStatement = database.prepare('DELETE FROM settings WHERE key = ?')

  function get(): AppSettings {
    const merged: Record<string, unknown> = {}
    for (const key of FIELDS) {
      const row = readStatement.get(key) as { value: string } | undefined
      merged[key] = readValue(row?.value, key)
    }
    // Clamping on read as well is deliberate belt-and-braces: a row written by a
    // hand edit or an older build can be out of range, and a scheduler that
    // honoured it would poll at a silly rate before anything rewrote it.
    const candidate: AppSettings = {
      pollVisibleSeconds: clampSetting('pollVisibleSeconds', Number(merged['pollVisibleSeconds'])),
      pollBackgroundSeconds: clampSetting(
        'pollBackgroundSeconds',
        Number(merged['pollBackgroundSeconds']),
      ),
      syncOnLaunch: Boolean(merged['syncOnLaunch']),
      dailyFullScan: Boolean(merged['dailyFullScan']),
      closeToTray: Boolean(merged['closeToTray']),
      launchOnStartup: Boolean(merged['launchOnStartup']),
      notifyOnNewMail: Boolean(merged['notifyOnNewMail']),
      notifyOnlyWhenHidden: Boolean(merged['notifyOnlyWhenHidden']),
      notifySound: notifySoundSchema.catch(DEFAULT_SETTINGS.notifySound).parse(merged['notifySound']),
      autoDownloadAttachments: Boolean(merged['autoDownloadAttachments']),
    }
    return candidate
  }

  function normalise(patch: Partial<AppSettings>): Partial<AppSettings> {
    // Validate the patch's *shape* first: an unknown key or a wrong type must be
    // refused before the current values are read, so a rejected patch cannot
    // half-apply.
    const parsed = appSettingsSchema.partial().safeParse(patch)
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')
      throw new AppErrorException('INVALID_ARGUMENT', `设置有误：${fields}`)
    }

    const updates: Partial<AppSettings> = {}
    if (parsed.data.pollVisibleSeconds !== undefined) {
      updates.pollVisibleSeconds = clampSetting('pollVisibleSeconds', parsed.data.pollVisibleSeconds)
    }
    if (parsed.data.pollBackgroundSeconds !== undefined) {
      updates.pollBackgroundSeconds = clampSetting(
        'pollBackgroundSeconds',
        parsed.data.pollBackgroundSeconds,
      )
    }
    if (parsed.data.syncOnLaunch !== undefined) updates.syncOnLaunch = parsed.data.syncOnLaunch
    if (parsed.data.dailyFullScan !== undefined) updates.dailyFullScan = parsed.data.dailyFullScan
    if (parsed.data.closeToTray !== undefined) updates.closeToTray = parsed.data.closeToTray
    if (parsed.data.launchOnStartup !== undefined) updates.launchOnStartup = parsed.data.launchOnStartup
    if (parsed.data.notifyOnNewMail !== undefined) updates.notifyOnNewMail = parsed.data.notifyOnNewMail
    if (parsed.data.notifyOnlyWhenHidden !== undefined) {
      updates.notifyOnlyWhenHidden = parsed.data.notifyOnlyWhenHidden
    }
    if (parsed.data.notifySound !== undefined) updates.notifySound = parsed.data.notifySound
    if (parsed.data.autoDownloadAttachments !== undefined) {
      updates.autoDownloadAttachments = parsed.data.autoDownloadAttachments
    }
    return updates
  }

  function set(patch: Partial<AppSettings>): AppSettings {
    const updates = normalise(patch)

    database.transaction(() => {
      for (const key of FIELDS) {
        const value = updates[key]
        if (value === undefined) continue
        writeStatement.run(key, JSON.stringify(value))
      }
    })()

    const next = get()
    for (const listener of listeners) listener(next)
    return next
  }

  function getSoundPath(): string | null {
    const row = readStatement.get(SOUND_PATH_KEY) as { value: string } | undefined
    if (row === undefined) return null
    try {
      const parsed: unknown = JSON.parse(row.value)
      return typeof parsed === 'string' && parsed.trim().length > 0 ? parsed : null
    } catch {
      return null
    }
  }

  function setSoundPath(filePath: string | null): void {
    if (filePath === null || filePath.trim().length === 0) {
      deleteStatement.run(SOUND_PATH_KEY)
      return
    }
    writeStatement.run(SOUND_PATH_KEY, JSON.stringify(filePath))
  }

  return {
    get,
    set,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSoundPath,
    setSoundPath,
  }
}
