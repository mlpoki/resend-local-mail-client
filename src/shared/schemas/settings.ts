import { z } from 'zod'

export const notifySoundSchema = z.enum(['off', 'system', 'custom'])

export type NotifySound = z.infer<typeof notifySoundSchema>

export const appSettingsSchema = z.strictObject({
  pollVisibleSeconds: z.number().int(),
  pollBackgroundSeconds: z.number().int(),
  syncOnLaunch: z.boolean(),
  dailyFullScan: z.boolean(),
  closeToTray: z.boolean(),
  launchOnStartup: z.boolean(),
  notifyOnNewMail: z.boolean(),
  notifyOnlyWhenHidden: z.boolean(),
  notifySound: notifySoundSchema,
  autoDownloadAttachments: z.boolean(),
})

export type AppSettings = z.infer<typeof appSettingsSchema>

export const settingsSetInput = z.strictObject({
  // Range clamping happens in the settings store, so the schema only checks types.
  patch: appSettingsSchema.partial(),
})

export type SettingsSetInput = z.infer<typeof settingsSetInput>

export interface PickSoundResult {
  filename: string
}

export interface SoundDataResult {
  mime: string
  dataUri: string
}

export interface AppNavigatePayload {
  view: 'inbox'
  mailId?: string
}

export interface AppPlaySoundPayload {
  mode: 'custom' | 'system'
  fallbackReason?: string
}
