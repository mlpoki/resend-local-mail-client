import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import {
  DatabaseVersionError,
  FtsUnavailableError,
  assertFtsAvailable,
  assertSupportedSqlite,
  closeDatabase,
  openDatabase,
} from '../../src/main/db'
import { runMigrations, type Migration } from '../../src/main/db/migrate'
import { MIGRATIONS } from '../../src/main/db/migrations'
import { freshDatabase, temporaryDatabasePath } from './temporary-database'

describe('assertSupportedSqlite', () => {
  it('accepts the bundled version and rejects anything below 3.34', () => {
    const database = freshDatabase()

    // The bundled SQLite is recent; the guard must pass it rather than
    // tripping on the sampling path itself.
    expect(assertSupportedSqlite(database)).toMatch(/^\d+\.\d+\.\d+$/)

    const tooOld = { prepare: () => ({ get: () => ({ version: '3.33.0' }) }) }
    expect(() => assertSupportedSqlite(tooOld as never)).toThrow(DatabaseVersionError)
    expect(() => assertSupportedSqlite(tooOld as never)).toThrow('3.33.0')

    // 3.34.0 is the lower bound and must be accepted.
    const boundary = { prepare: () => ({ get: () => ({ version: '3.34.0' }) }) }
    expect(assertSupportedSqlite(boundary as never)).toBe('3.34.0')
  })
})

describe('assertFtsAvailable', () => {
  it('proves FTS5 + trigram works and leaves no probe table behind', () => {
    const database = new Database(':memory:')

    try {
      expect(() => assertFtsAvailable(database)).not.toThrow()
      const leftover = database
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%fts_probe%' OR name LIKE '__fts_probe%'")
        .all()
      expect(leftover).toHaveLength(0)
    } finally {
      database.close()
    }
  })

  it('rejects a connection where FTS5 is unavailable', () => {
    // A stand-in for a build compiled without FTS5: creating the virtual table
    // is where the missing module surfaces.
    const withoutFts = {
      exec: () => {
        throw new Error('no such module: fts5')
      },
    }

    expect(() => assertFtsAvailable(withoutFts as never)).toThrow(FtsUnavailableError)
    expect(() => assertFtsAvailable(withoutFts as never)).toThrow('no such module: fts5')
  })
})

describe('runMigrations', () => {
  it('applies each migration once and records a single ledger row', () => {
    // The runner is exercised on its own connection: `openDatabase` also applies
    // the baseline chain, which would mask what these cases are about.
    const database = new Database(':memory:')
    const migrations: Migration[] = [
      {
        id: '0001_probe',
        up: (db) => db.exec('CREATE TABLE probe (id TEXT PRIMARY KEY)'),
      },
    ]

    expect(runMigrations(database, { migrations }).applied).toEqual(['0001_probe'])
    expect(runMigrations(database, { migrations }).applied).toEqual([])

    const ledger = database
      .prepare("SELECT key FROM schema_meta WHERE key = 'migration:0001_probe'")
      .all()
    expect(ledger).toHaveLength(1)
    database.close()
  })

  it('runs the full migration chain twice on the same clean database', () => {
    const path = temporaryDatabasePath()
    const first = openDatabase({ path })
    const firstLedger = first.prepare('SELECT key, value FROM schema_meta ORDER BY key').all()
    closeDatabase(first)

    const second = openDatabase({ path })
    try {
      // Re-opening must not re-apply anything and must not duplicate ledger rows.
      expect(second.prepare('SELECT key, value FROM schema_meta ORDER BY key').all()).toEqual(firstLedger)
      expect(firstLedger.length).toBeGreaterThan(0)

      // The §4 pragmas hold on both a cold and a warm open.
      expect(second.pragma('journal_mode', { simple: true })).toBe('wal')
      expect(second.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(runMigrations(second, { migrations: MIGRATIONS }).applied).toEqual([])
    } finally {
      closeDatabase(second)
    }
  })

  it('refuses to open a database written by a newer build', () => {
    const database = new Database(':memory:')
    const older: Migration[] = [{ id: '0000_probe', up: (db) => db.exec('CREATE TABLE probe (id TEXT PRIMARY KEY)') }]
    const newer: Migration[] = [
      ...older,
      { id: '0001_probe', up: (db) => db.exec('CREATE TABLE probe2 (id TEXT PRIMARY KEY)') },
    ]

    // A newer build applies both, then an older build sees an id it cannot know.
    runMigrations(database, { migrations: newer })
    expect(() => runMigrations(database, { migrations: older })).toThrow(
      'Database has migration "0001_probe" which this build does not know',
    )
    database.close()
  })

  it('leaves neither schema nor ledger behind when a migration throws', () => {
    const database = new Database(':memory:')
    const migrations: Migration[] = [
      {
        id: '0001_broken',
        up: (db) => {
          db.exec('CREATE TABLE half (id TEXT PRIMARY KEY)')
          throw new Error('boom')
        },
      },
    ]

    try {
      expect(() => runMigrations(database, { migrations })).toThrow('boom')

      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half'")
        .all()
      expect(tables).toHaveLength(0)
      const ledger = database.prepare('SELECT key FROM schema_meta').all()
      expect(ledger).toHaveLength(0)
    } finally {
      database.close()
    }
  })
})

describe('openDatabase', () => {
  it('creates the database file, its directory and the required pragmas', () => {
    const database = freshDatabase()

    expect(database.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(database.pragma('foreign_keys', { simple: true })).toBe(1)
    const meta = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
      .get()
    expect(meta).toBeDefined()
  })
})
