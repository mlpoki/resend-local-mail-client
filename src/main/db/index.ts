import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { runMigrations } from './migrate'
import { MIGRATIONS } from './migrations'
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

/** A parsed `sqlite_version()` value. */
interface SqliteVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

/**
 * Lowest SQLite that has the FTS5 `trigram` tokenizer, which the search index
 * depends on (`docs/v1-scope.md` §4).
 */
const MINIMUM_SQLITE_VERSION: SqliteVersion = { major: 3, minor: 34, patch: 0 }

function formatVersion(version: SqliteVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`
}

function parseVersion(raw: string): SqliteVersion {
  const [major = 0, minor = 0, patch = 0] = raw
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0))
  return { major, minor, patch }
}

export class DatabaseVersionError extends Error {
  readonly version: string

  constructor(version: string) {
    super(
      `SQLite ${version} is too old: this build needs ${formatVersion(MINIMUM_SQLITE_VERSION)} or newer for the FTS5 trigram tokenizer`,
    )
    this.name = 'DatabaseVersionError'
    this.version = version
  }
}

function isAtLeast(version: SqliteVersion, minimum: SqliteVersion): boolean {
  return (
    version.major > minimum.major ||
    (version.major === minimum.major &&
      (version.minor > minimum.minor || (version.minor === minimum.minor && version.patch >= minimum.patch)))
  )
}

/** Reads `sqlite_version()` and rejects a build too old for the search index. */
export function assertSupportedSqlite(database: MailDatabase): string {
  const row = database.prepare('SELECT sqlite_version() AS version').get() as { version: string }
  const version = row.version
  if (!isAtLeast(parseVersion(version), MINIMUM_SQLITE_VERSION)) throw new DatabaseVersionError(version)
  return version
}

export class FtsUnavailableError extends Error {
  constructor(reason: string) {
    super(`This SQLite build cannot back the search index: ${reason}`)
    this.name = 'FtsUnavailableError'
  }
}

/**
 * Proves FTS5 with the trigram tokenizer actually works before any migration
 * needs it (`docs/v1-implementation-spec.md` A-05).
 *
 * A version check alone is not enough: FTS5 is a compile-time option, so a build
 * can report 3.45 and still lack it. The probe runs on a throwaway temp table
 * that is dropped again, so it leaves no trace in `sqlite_master`.
 */
export function assertFtsAvailable(database: MailDatabase): void {
  let created = false
  try {
    database.exec("CREATE VIRTUAL TABLE temp.__fts_probe USING fts5(body, tokenize='trigram')")
    created = true
    database.exec("INSERT INTO temp.__fts_probe (body) VALUES ('trigram probe')")
    const hit = database.prepare("SELECT COUNT(*) AS n FROM temp.__fts_probe WHERE body MATCH ?").get('"igr"') as {
      n: number
    }
    if (hit.n !== 1) throw new FtsUnavailableError('FTS5 matched nothing for a known trigram substring')
  } catch (error) {
    if (error instanceof FtsUnavailableError) throw error
    throw new FtsUnavailableError(error instanceof Error ? error.message : String(error))
  } finally {
    if (created) database.exec('DROP TABLE temp.__fts_probe')
  }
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
    assertFtsAvailable(database)
    // WAL keeps reads available while a sync batch writes.
    database.pragma('journal_mode = WAL')
    // §4 requires foreign keys on. better-sqlite3 already defaults this to ON,
    // so stating it is belt-and-braces against the driver default changing; it
    // is per-connection either way, so it is set on every open.
    database.pragma('foreign_keys = ON')
    // better-sqlite3 already defaults to 5000 ms; stated here so the lock-wait
    // budget is a deliberate choice rather than an inherited default.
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
