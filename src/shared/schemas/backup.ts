import { z } from 'zod'

export const backupExportInput = z.strictObject({
  targetPath: z.string().min(1),
})

export const backupRestoreInput = z.strictObject({
  sourcePath: z.string().min(1),
})

export type BackupExportInput = z.infer<typeof backupExportInput>
export type BackupRestoreInput = z.infer<typeof backupRestoreInput>
