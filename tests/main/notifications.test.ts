import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMailNotifier,
  CUSTOM_SOUND_FALLBACK_REASON,
  type NotificationOptions,
} from '../../src/main/notifications'
import { createSettingsStore } from '../../src/main/settings'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

function makeHarness(overrides: {
  foreground?: boolean
  supported?: boolean
  validCustomSound?: boolean
} = {}) {
  const database = freshDatabase('mail-notify-')
  const settings = createSettingsStore({ database })
  const shown: NotificationOptions[] = []
  const onOpenInbox = vi.fn()
  const playSystemSound = vi.fn()
  const playCustomSound = vi.fn()
  const onSoundFallback = vi.fn()

  const notifier = createMailNotifier({
    settings,
    isWindowForeground: () => overrides.foreground ?? false,
    isSupported: () => overrides.supported ?? true,
    showNotification: (opts) => {
      shown.push(opts)
    },
    onOpenInbox,
    playSystemSound,
    playCustomSound,
    hasValidCustomSound: async () => overrides.validCustomSound ?? true,
    onSoundFallback,
  })

  return {
    settings,
    notifier,
    shown,
    onOpenInbox,
    playSystemSound,
    playCustomSound,
    onSoundFallback,
  }
}

describe('notifications · summary batching and click navigation', () => {
  it('merges 3 new mails into a single summary notification with silent=true and no body text', async () => {
    const h = makeHarness()

    const outcome = await h.notifier.notifyNewMails([
      { id: 'local-3', from: 'alice@example.com', subject: 'Invoice #3' },
      { id: 'local-2', from: 'bob@example.com', subject: 'Report' },
      { id: 'local-1', from: 'carol@example.com', subject: 'Hello' },
    ])

    expect(outcome).toEqual({ notified: true })
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]!.title).toBe('3 封新邮件')
    expect(h.shown[0]!.body).toBe('最新：alice@example.com · Invoice #3')
    expect(h.shown[0]!.silent).toBe(true)
    expect(h.playSystemSound).toHaveBeenCalledTimes(1)

    h.shown[0]!.onClick()
    expect(h.onOpenInbox).toHaveBeenCalledWith(undefined)
  })

  it('opens the specific mail when a single new mail notification is clicked', async () => {
    const h = makeHarness()

    await h.notifier.notifyNewMails([
      { id: 'local-42', from: 'boss@example.com', subject: 'Quarterly Review' },
    ])

    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]!.title).toBe('新邮件')
    expect(h.shown[0]!.body).toBe('boss@example.com · Quarterly Review')
    expect(h.shown[0]!.silent).toBe(true)

    h.shown[0]!.onClick()
    expect(h.onOpenInbox).toHaveBeenCalledWith('local-42')
  })
})

describe('notifications · suppression rules', () => {
  it('does not notify when notifyOnNewMail is false', async () => {
    const h = makeHarness()
    h.settings.set({ notifyOnNewMail: false })

    const outcome = await h.notifier.notifyNewMails([
      { id: 'local-1', from: 'a@test.com', subject: 'Hi' },
    ])

    expect(outcome).toEqual({ notified: false, reason: 'disabled' })
    expect(h.shown).toHaveLength(0)
    expect(h.playSystemSound).not.toHaveBeenCalled()
  })

  it('does not notify when notifyOnlyWhenHidden is true and window is foreground', async () => {
    const h = makeHarness({ foreground: true })
    h.settings.set({ notifyOnNewMail: true, notifyOnlyWhenHidden: true })

    const outcome = await h.notifier.notifyNewMails([
      { id: 'local-1', from: 'a@test.com', subject: 'Hi' },
    ])

    expect(outcome).toEqual({ notified: false, reason: 'foreground' })
    expect(h.shown).toHaveLength(0)
  })

  it('still notifies in foreground when notifyOnlyWhenHidden is false', async () => {
    const h = makeHarness({ foreground: true })
    h.settings.set({ notifyOnNewMail: true, notifyOnlyWhenHidden: false })

    const outcome = await h.notifier.notifyNewMails([
      { id: 'local-1', from: 'a@test.com', subject: 'Hi' },
    ])

    expect(outcome).toEqual({ notified: true })
    expect(h.shown).toHaveLength(1)
  })
})

describe('notifications · sound modes and fallback', () => {
  it('plays nothing when notifySound is off', async () => {
    const h = makeHarness()
    h.settings.set({ notifySound: 'off' })

    await h.notifier.notifyNewMails([{ id: 'local-1', from: 'a@test.com', subject: 'Hi' }])

    expect(h.shown).toHaveLength(1)
    expect(h.playSystemSound).not.toHaveBeenCalled()
    expect(h.playCustomSound).not.toHaveBeenCalled()
  })

  it('plays custom sound when valid path is configured', async () => {
    const h = makeHarness({ validCustomSound: true })
    h.settings.set({ notifySound: 'custom' })
    h.settings.setSoundPath('C:\\Sounds\\ping.wav')

    await h.notifier.notifyNewMails([{ id: 'local-1', from: 'a@test.com', subject: 'Hi' }])

    expect(h.playCustomSound).toHaveBeenCalledTimes(1)
    expect(h.playSystemSound).not.toHaveBeenCalled()
    expect(h.onSoundFallback).not.toHaveBeenCalled()
  })

  it('falls back to system sound and notifies caller when custom sound file is missing', async () => {
    const h = makeHarness({ validCustomSound: false })
    h.settings.set({ notifySound: 'custom' })
    h.settings.setSoundPath('C:\\Sounds\\deleted.wav')

    await h.notifier.notifyNewMails([{ id: 'local-1', from: 'a@test.com', subject: 'Hi' }])

    expect(h.playCustomSound).not.toHaveBeenCalled()
    expect(h.playSystemSound).toHaveBeenCalledTimes(1)
    expect(h.settings.get().notifySound).toBe('system')
    expect(h.settings.getSoundPath()).toBeNull()
    expect(h.onSoundFallback).toHaveBeenCalledWith(CUSTOM_SOUND_FALLBACK_REASON)
  })
})
