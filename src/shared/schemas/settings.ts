import { z } from 'zod'
import { noInput } from './credential'

export const appSettingsSchema = z.strictObject({
  pollVisibleSeconds: z.number().int(),
  pollBackgroundSeconds: z.number().int(),
  syncOnLaunch: z.boolean(),
  dailyFullScan: z.boolean(),
  closeToTray: z.boolean(),
})

export type AppSettings = z.infer<typeof appSettingsSchema>

export const settingsSetInput = z.strictObject({
  // Range clamping happens in the settings store, so the schema only checks types.
  patch: appSettingsSchema.partial(),
})

export type SettingsSetInput = z.infer<typeof settingsSetInput>

export const settingsGetInput = noInput
