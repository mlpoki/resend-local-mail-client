import type { Migration } from '../migrate'

export const deletedEmailTombstonesMigration: Migration = {
  id: '0003_deleted_email_tombstones',
  up(database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS deleted_email_tombstones (
        resend_email_id TEXT PRIMARY KEY,
        deleted_at TEXT NOT NULL
      )
    `)
  },
}
