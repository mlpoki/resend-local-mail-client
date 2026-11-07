/**
 * The migration ledger, and the one DDL statement every other migration can
 * assume has already run.
 *
 * `schema_meta` cannot itself be recorded in `schema_meta`, so it is created
 * with `IF NOT EXISTS` before the ledger is read; that makes a warm database
 * safe without needing a separate "bootstrap" version.
 */
export const SCHEMA_META_DDL = 'CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
