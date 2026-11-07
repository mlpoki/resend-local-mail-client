import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { runMigrations } from './migrate'
import { MIGRATIONS } from './migrations/0001_baseline'
import type { MailDatabase } from './types'

/**
 * SQLite connection for the local archive.
 *
 * `main/db` never imports `electron` (see `docs/v1-scope.md` §3), so the caller
 * passes the file path and the module stays unit-testable.
 */
export type { MailDatabase }

export interface OpenDatabaseOptions {
  /** Absolute path of the database file. Its directory is created on demand. */
  path: string
}

/**
 * Lowest SQLite that has the FTS5 `trigram` tokenizer, which the search index
 * depends on (`docs/v1-scope.md` §4).
 */
const MINIMUM_SQLITE_VERSION = [3, 34, 0] as const

export class DatabaseVersionError extends Error {
  readonly version: string

  constructor(version: string) {
    super(
      `SQLite ${version} is too old: this build needs ${MINIMUM_SQLITE_VERSION.join('.')} or newer for the FTS5 trigram tokenizer`,
    )
    this.name = 'DatabaseVersionError'
    this.version = version
  }
}

function parseVersion(raw: string): readonly [number, number, number] {
  const parts = raw.split('.').map((part) => Number.parseInt(part, 10))
  return [
    Number.isFinite(parts[0]) ? (parts[0] as number) : 0,
    Number.isFinite(parts[1]) ? (parts[1] as number) : 0,
    Number.isFinite(parts[2]) ? (parts[2] as number) : 0,
  ]
}

function isAtLeast(version: readonly [number, number, number], minimum: readonly [number, number, number]): boolean {
  for (let index = 0; index < minimum.length; index += 1) {
    const actual = version[index] as number
    const wanted = minimum[index] as number
    if (actual !== wanted) return actual > wanted
  }
  return true
}

/** Reads `sqlite_version()` and rejects a build too old for the search index. */
export function assertSupportedSqlite(database: MailDatabase): string {
  const row = database.prepare('SELECT sqlite_version() AS version').get() as { version: string }
  const version = row.version
  if (!isAtLeast(parseVersion(version), MINIMUM_SQLITE_VERSION)) throw new DatabaseVersionError(version)
  return version
}

/**
 * Opens (creating if needed) the archive database, applies the pragmas the
 * schema relies on and brings the schema up to date. Safe to call again on an
 * existing file: migrations only run when their version is missing.
 */
export function openDatabase(options: OpenDatabaseOptions): MailDatabase {
  mkdirSync(dirname(options.path), { recursive: true })

  const database = new Database(options.path)
  try {
    assertSupportedSqlite(database)
    // WAL keeps reads available while a sync batch writes. `foreign_keys` is
    // per-connection, so it has to be set on every open, not baked into a file.
    database.pragma('journal_mode = WAL')
    database.pragma('foreign_keys = ON')
    database.pragma('busy_timeout = 5000')
    runMigrations(database, { migrations: MIGRATIONS })
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

export function closeDatabase(database: MailDatabase): void {
  if (database.open) database.close()
}
