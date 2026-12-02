import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { DEFAULT_SETTINGS } from '../../src/shared/settings'
import { createSettingsHandlers } from '../../src/main/ipc/settings'
import { createSettingsStore } from '../../src/main/settings'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'
import type { MailDatabase } from '../../src/main/db'

/**
 * A-14: `settings.get` / `settings.set` / `settings.pickSound` / `settings.soundData`
 * over the `settings` table, with defaults and range clamping from `docs/v1-scope.md` §5.
 */
const tempDirs: string[] = []

afterEach(() => {
  cleanupDatabases()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function freshSoundDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mail-sound-'))
  tempDirs.push(dir)
  return dir
}

function store(database: MailDatabase = freshDatabase('mail-settings-')) {
  return createSettingsStore({ database })
}

function rawRows(database: MailDatabase): Record<string, string> {
  const rows = database.prepare('SELECT key, value FROM settings ORDER BY key').all() as {
    key: string
    value: string
  }[]
  return Object.fromEntries(rows.map((row) => [row.key, row.value]))
}

describe('settings · defaults', () => {
  it('answers the documented defaults before anything has been written', () => {
    const settings = store()

    expect(settings.get()).toEqual({
      pollVisibleSeconds: 10,
      pollBackgroundSeconds: 60,
      syncOnLaunch: true,
      dailyFullScan: true,
      closeToTray: false,
      launchOnStartup: false,
      notifyOnNewMail: true,
      notifyOnlyWhenHidden: true,
      notifySound: 'system',
      autoDownloadAttachments: false,
    })
  })

  it('does not create rows just because it was read', () => {
    // Reads happen on every scheduler tick; writing on read would turn a poll
    // loop into a write loop.
    const database = freshDatabase('mail-settings-')
    store(database).get()

    expect(rawRows(database)).toEqual({})
  })
})

describe('settings · clamping', () => {
  it('clamps pollVisibleSeconds to the 10–600 range', () => {
    const settings = store()

    expect(settings.set({ pollVisibleSeconds: 1 }).pollVisibleSeconds).toBe(10)
    expect(settings.set({ pollVisibleSeconds: 99_999 }).pollVisibleSeconds).toBe(600)
    // In-range values are untouched, including the boundaries.
    expect(settings.set({ pollVisibleSeconds: 600 }).pollVisibleSeconds).toBe(600)
    expect(settings.set({ pollVisibleSeconds: 10 }).pollVisibleSeconds).toBe(10)
  })

  it('clamps pollBackgroundSeconds to 0–1800, keeping 0 meaningful', () => {
    const settings = store()

    // 0 is not "unset": it means "do not poll while the window is unfocused".
    expect(settings.set({ pollBackgroundSeconds: -1 }).pollBackgroundSeconds).toBe(0)
    expect(settings.set({ pollBackgroundSeconds: 0 }).pollBackgroundSeconds).toBe(0)
    expect(settings.set({ pollBackgroundSeconds: 7_200 }).pollBackgroundSeconds).toBe(1_800)
  })
})

describe('settings · patch semantics', () => {
  it('only changes the fields the patch carries', () => {
    const settings = store()
    settings.set({ pollVisibleSeconds: 120, closeToTray: true, notifySound: 'off' })

    const patched = settings.set({ dailyFullScan: false })

    expect(patched).toEqual({
      pollVisibleSeconds: 120,
      pollBackgroundSeconds: 60,
      syncOnLaunch: true,
      dailyFullScan: false,
      closeToTray: true,
      launchOnStartup: false,
      notifyOnNewMail: true,
      notifyOnlyWhenHidden: true,
      notifySound: 'off',
      autoDownloadAttachments: false,
    })
  })

  it('returns the whole settings object so a caller never has to merge', () => {
    const settings = store()
    expect(settings.set({ syncOnLaunch: false })).toMatchObject({
      syncOnLaunch: false,
      pollVisibleSeconds: DEFAULT_SETTINGS.pollVisibleSeconds,
    })
  })
})

describe('settings · refusals', () => {
  it('rejects a wrong field type with INVALID_ARGUMENT and writes nothing', () => {
    const database = freshDatabase('mail-settings-')
    const settings = store(database)

    // The router's Zod gate already refuses this payload; the store refuses it
    // too, because a value that reaches the table unvalidated is a corrupt
    // setting that every later reader would trust.
    let code = null
    try {
      settings.set({ pollVisibleSeconds: '60' } as unknown as { pollVisibleSeconds: number })
    } catch (error) {
      code = error instanceof AppErrorException ? error.code : 'not-an-AppErrorException'
    }

    expect(code).toBe('INVALID_ARGUMENT')
    expect(rawRows(database)).toEqual({})
    expect(settings.get()).toEqual(DEFAULT_SETTINGS)
  })

  it('rejects an unknown field instead of silently dropping it', () => {
    const settings = store()

    expect(() => settings.set({ pollVisableSeconds: 120 } as unknown as object)).toThrow(
      AppErrorException,
    )
  })

  it('rejects notifySoundPath in settings.set with INVALID_ARGUMENT and writes nothing', () => {
    const database = freshDatabase('mail-settings-')
    const settings = store(database)

    let code = null
    try {
      settings.set({ notifySoundPath: 'C:\\Windows\\Media\\notify.wav' } as unknown as object)
    } catch (error) {
      code = error instanceof AppErrorException ? error.code : 'other'
    }

    expect(code).toBe('INVALID_ARGUMENT')
    expect(rawRows(database)).toEqual({})
  })
})

describe('settings · persistence', () => {
  it('is still in force for a store opened later on the same file', () => {
    const database = freshDatabase('mail-settings-')
    store(database).set({
      pollVisibleSeconds: 45,
      pollBackgroundSeconds: 0,
      launchOnStartup: true,
      notifyOnNewMail: false,
      notifyOnlyWhenHidden: false,
      notifySound: 'custom',
      autoDownloadAttachments: true,
    })

    // "重启后仍生效": a new store, same file, no shared memory.
    expect(store(database).get()).toMatchObject({
      pollVisibleSeconds: 45,
      pollBackgroundSeconds: 0,
      launchOnStartup: true,
      notifyOnNewMail: false,
      notifyOnlyWhenHidden: false,
      notifySound: 'custom',
      autoDownloadAttachments: true,
    })
  })

  it('stores the clamped value, not the value that was asked for', () => {
    const database = freshDatabase('mail-settings-')
    store(database).set({ pollVisibleSeconds: 1 })

    expect(JSON.parse(rawRows(database)['pollVisibleSeconds'] ?? 'null')).toBe(10)
  })

  it('stores notifySoundPath privately without exposing it in get()', () => {
    const database = freshDatabase('mail-settings-')
    const settings = store(database)
    settings.setSoundPath('C:\\Sounds\\ding.wav')

    expect(settings.getSoundPath()).toBe('C:\\Sounds\\ding.wav')
    expect('notifySoundPath' in settings.get()).toBe(false)
    expect(store(database).getSoundPath()).toBe('C:\\Sounds\\ding.wav')

    settings.setSoundPath(null)
    expect(settings.getSoundPath()).toBeNull()
  })
})

describe('settings · custom sound IPC handlers', () => {
  it('pickSound returns null when cancelled and leaves sound path untouched', async () => {
    const settings = store()
    const handlers = createSettingsHandlers({
      store: settings,
      pickSoundFile: async () => null,
    })

    const result = await (handlers['settings.pickSound'] as () => Promise<unknown>)()
    expect(result).toBeNull()
    expect(settings.getSoundPath()).toBeNull()
  })

  it('pickSound returns only { filename } without leaking the absolute path', async () => {
    const dir = freshSoundDir()
    const file = join(dir, 'alert.wav')
    writeFileSync(file, Buffer.from('RIFFtest'))

    const settings = store()
    const handlers = createSettingsHandlers({
      store: settings,
      pickSoundFile: async () => file,
    })

    const result = await (handlers['settings.pickSound'] as () => Promise<unknown>)()
    expect(result).toEqual({ filename: 'alert.wav' })
    expect(JSON.stringify(result)).not.toContain(dir)
    expect(settings.getSoundPath()).toBe(file)
  })

  it('pickSound rejects unsupported extensions with INVALID_ARGUMENT', async () => {
    const dir = freshSoundDir()
    const file = join(dir, 'script.exe')
    writeFileSync(file, Buffer.from('MZ'))

    const settings = store()
    const handlers = createSettingsHandlers({
      store: settings,
      pickSoundFile: async () => file,
    })

    await expect((handlers['settings.pickSound'] as () => Promise<unknown>)()).rejects.toThrow(
      AppErrorException,
    )
    expect(settings.getSoundPath()).toBeNull()
  })

  it('soundData returns data: URI and filename without path, and returns null after file deletion', async () => {
    const dir = freshSoundDir()
    const file = join(dir, 'chime.mp3')
    writeFileSync(file, Buffer.from('ID3data'))

    const settings = store()
    settings.setSoundPath(file)
    const handlers = createSettingsHandlers({ store: settings })

    const data = await (handlers['settings.soundData'] as () => Promise<unknown>)()
    expect(data).toEqual({
      mime: 'audio/mpeg',
      dataUri: `data:audio/mpeg;base64,${Buffer.from('ID3data').toString('base64')}`,
    })
    expect(JSON.stringify(data)).not.toContain(dir)

    rmSync(file)
    const missing = await (handlers['settings.soundData'] as () => Promise<unknown>)()
    expect(missing).toBeNull()
  })
})
