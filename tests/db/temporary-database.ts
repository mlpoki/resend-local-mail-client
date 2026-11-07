import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { closeDatabase, openDatabase, type MailDatabase } from '../../src/main/db'

/**
 * Temporary databases for the `db` tests.
 *
 * Every database is opened through `openDatabase`, so the tests exercise the
 * real pragmas and the real migration chain rather than a hand-built schema.
 */
const directories: string[] = []
const opened: MailDatabase[] = []

/** A database file in a fresh temporary directory; the directory is removed afterwards. */
export function temporaryDatabasePath(prefix = 'mail-db-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  directories.push(directory)
  return join(directory, 'database', 'mail.db')
}

/** A migrated database in a fresh temporary directory, closed and removed afterwards. */
export function freshDatabase(prefix = 'mail-schema-'): MailDatabase {
  const database = openDatabase({ path: temporaryDatabasePath(prefix) })
  opened.push(database)
  return database
}

/** Closes and removes everything a test registered. */
export function cleanupDatabases(): void {
  while (opened.length > 0) {
    const database = opened.pop()
    if (database !== undefined) closeDatabase(database)
  }
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
}

// Each db test file registers this once instead of copying the teardown.
afterEach(cleanupDatabases)
