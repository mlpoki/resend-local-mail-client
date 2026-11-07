/**
 * The `schema_meta` migration ledger table.
 *
 * Not a `Migration`: it carries no ledger row of its own, so it is created
 * unconditionally before the ledger is read. A migration cannot own it, because
 * the runner has to read the ledger in order to decide which migrations run.
 *
 * Spec (A-05) files this under `migrations/0000_meta.ts`; the name is kept for
 * that reason even though `bootstrap` describes the job better.
 */
export const SCHEMA_META_DDL = 'CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
