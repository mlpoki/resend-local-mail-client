import type Database from 'better-sqlite3'

/**
 * The archive connection type.
 *
 * Lives in its own module so `migrate.ts` and the migrations can depend on the
 * type without importing the module that opens the connection, which would make
 * the two files import each other.
 */
export type MailDatabase = Database.Database
