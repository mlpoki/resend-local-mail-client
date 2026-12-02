import type { Migration } from '../migrate'

/**
 * Adds `address_preferences` so catch-all landing addresses can be pinned (ordered newest-pinned
 * first) or hidden from sidebar/inbox/unread/starred views without mutating mail rows.
 */
export const addressPreferencesMigration: Migration = {
  id: '0002_address_preferences',
  up(database) {
    database.exec(`
      CREATE TABLE address_preferences (
        address TEXT PRIMARY KEY,
        pinned_at TEXT,
        is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1)),
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_address_preferences_hidden
        ON address_preferences(is_hidden) WHERE is_hidden = 1;
    `)
  },
}
