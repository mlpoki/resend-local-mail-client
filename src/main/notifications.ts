import { CUSTOM_SOUND_FALLBACK_REASON } from '../shared/settings'
import type { SyncedMailSummary } from './core/sync/runner'
import type { SettingsStore } from './settings'

export { CUSTOM_SOUND_FALLBACK_REASON }

/**
 * New-mail desktop notifications and sound playback coordinator (#14).
 *
 * All notifications pass `silent: true` so the OS toast never plays its own
 * XML-configured sound; audio is always triggered explicitly by the app so
 * `off` / `system` / `custom` behave consistently and custom-file fallback works.
 */
export interface NotificationOptions {
  title: string
  body: string
  silent: true
  onClick: () => void
}

export interface MailNotifierDeps {
  settings: Pick<SettingsStore, 'get' | 'set' | 'getSoundPath' | 'setSoundPath'>
  isWindowForeground: () => boolean
  isSupported: () => boolean
  showNotification: (options: NotificationOptions) => void
  onOpenInbox: (mailId?: string) => void
  playSystemSound: () => void
  playCustomSound: () => void
  hasValidCustomSound: (filePath: string) => Promise<boolean>
  onSoundFallback: (reason: string) => void
}

export type NotifyOutcome =
  | { notified: true }
  | { notified: false; reason: 'empty' | 'disabled' | 'foreground' }

export interface MailNotifier {
  notifyNewMails(mails: SyncedMailSummary[]): Promise<NotifyOutcome>
}

function compactText(value: string, fallback: string): string {
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned : fallback
}

/** Creates the desktop notification and sound coordinator for newly synced mail. */
export function createMailNotifier(deps: MailNotifierDeps): MailNotifier {
  async function playConfiguredSound(mode: 'off' | 'system' | 'custom'): Promise<void> {
    if (mode === 'off') return
    if (mode === 'system') {
      deps.playSystemSound()
      return
    }

    const soundPath = deps.settings.getSoundPath()
    const valid = soundPath !== null && (await deps.hasValidCustomSound(soundPath))
    if (valid) {
      deps.playCustomSound()
      return
    }

    // Custom file is missing, unreadable or invalid: fall back cleanly to system sound.
    deps.settings.set({ notifySound: 'system' })
    deps.settings.setSoundPath(null)
    deps.playSystemSound()
    deps.onSoundFallback(CUSTOM_SOUND_FALLBACK_REASON)
  }

  return {
    async notifyNewMails(mails) {
      const [first] = mails
      if (first === undefined) return { notified: false, reason: 'empty' }

      const current = deps.settings.get()
      if (!current.notifyOnNewMail) return { notified: false, reason: 'disabled' }
      if (current.notifyOnlyWhenHidden && deps.isWindowForeground()) {
        return { notified: false, reason: 'foreground' }
      }

      const from = compactText(first.from, '未知发件人')
      const subject = compactText(first.subject, '(无主题)')
      const isSingle = mails.length === 1
      const title = isSingle ? '新邮件' : `${String(mails.length)} 封新邮件`
      const body = isSingle ? `${from} · ${subject}` : `最新：${from} · ${subject}`
      const targetMailId = isSingle ? first.id : undefined

      if (deps.isSupported()) {
        deps.showNotification({
          title,
          body,
          silent: true,
          onClick: () => deps.onOpenInbox(targetMailId),
        })
      }

      await playConfiguredSound(current.notifySound)
      return { notified: true }
    },
  }
}
