import type { Migration } from '../migrate'
import { baselineMigration } from './0001_baseline'
import { addressPreferencesMigration } from './0002_address_preferences'

import { deletedEmailTombstonesMigration } from './0003_deleted_email_tombstones'

/**
 * Every migration, in apply order.
 *
 * Kept apart from the migration files so adding a version is a one-line change
 * here instead of an edit to the newest migration. The ids double as the
 * `schema_meta` ledger order, and `runMigrations` applies them in array order.
 */
export const MIGRATIONS: readonly Migration[] = [
  baselineMigration,
  addressPreferencesMigration,
  deletedEmailTombstonesMigration,
]
