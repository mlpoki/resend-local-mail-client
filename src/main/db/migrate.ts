import type { MailDatabase } from './types'
import { SCHEMA_META_DDL } from './migrations/0000_meta'

/** One versioned, forward-only schema step. */
export interface Migration {
  /** Stable identifier; also the `schema_meta` ledger key. Must sort in apply order. */
  readonly id: string
  /** Applies the step. Runs inside a transaction together with its ledger row. */
  readonly up: (database: MailDatabase) => void
}

export { SCHEMA_META_DDL }

const LEDGER_PREFIX = 'migration:'

function ledgerKey(id: string): string {
  return `${LEDGER_PREFIX}${id}`
}

function appliedIds(database: MailDatabase): Set<string> {
  const rows = database
    .prepare('SELECT key FROM schema_meta WHERE key LIKE ?')
    .all(`${LEDGER_PREFIX}%`) as { key: string }[]
  return new Set(rows.map((row) => row.key.slice(LEDGER_PREFIX.length)))
}

export interface RunMigrationsOptions {
  readonly migrations?: readonly Migration[]
  readonly now?: () => Date
}

export interface MigrationResult {
  /** Ids applied by this call, in order. Empty when the schema was already current. */
  readonly applied: readonly string[]
}

/**
 * Applies every migration whose id is not yet in `schema_meta`.
 *
 * Re-running on an up-to-date file applies nothing, so callers may invoke this
 * on every start. Each migration and its ledger row share one transaction, so a
 * failure leaves neither a half-applied schema nor a ledger entry.
 */
export function runMigrations(
  database: MailDatabase,
  options: RunMigrationsOptions = {},
): MigrationResult {
  const migrations = options.migrations ?? []
  const now = options.now ?? (() => new Date())

  database.exec(SCHEMA_META_DDL)
  const alreadyApplied = appliedIds(database)
  const known = new Set(migrations.map((migration) => migration.id))

  for (const id of alreadyApplied) {
    // A database written by a newer build must not be silently downgraded.
    if (!known.has(id)) throw new Error(`Database has migration "${id}" which this build does not know`)
  }

  const applied: string[] = []
  for (const migration of migrations) {
    if (alreadyApplied.has(migration.id)) continue
    database.transaction(() => {
      migration.up(database)
      database
        .prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
        .run(ledgerKey(migration.id), now().toISOString())
    })()
    applied.push(migration.id)
  }

  return { applied }
}
