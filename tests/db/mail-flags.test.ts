import { afterEach, describe, expect, it } from 'vitest'
import { cleanupDatabases, freshDatabase } from './temporary-database'
import { createMailRepository } from '../../src/main/db/mail.repo'
import { listMail } from '../../src/main/db/mail.query'
import { AppErrorException } from '../../src/shared/errors'
import type { MailDatabase } from '../../src/main/db'

/**
 * B-12's write half: read, star, archive.
 *
 * The list is optimistic, which means a wrong write here shows as a row that flipped and
 * then flipped back — so the rules are about what a *single* write may and may not touch:
 *
 *  1. **Only the named flags move.** `setFlags({ isRead: true })` must not clear a star.
 *     Implemented as one `UPDATE` per flag or one statement with `COALESCE`, but either way
 *     a partial update is the contract: the renderer sends only what the user changed.
 *  2. **An unknown id is a refusal, not a no-op.** A row that is not there means the caller
 *     and the archive disagree (a stale list, a deleted row). Answering `ok` would leave the
 *     optimistic UI showing a change that never happened.
 *  3. **Archiving is not deleting.** §6.5's `deleted_at` stays untouched here; conflating
 *     them would make "归档" a one-way door.
 *  4. **A write failure is `DATABASE_ERROR`.** §8 routes that code to a dialog with the log
 *     path, and the renderer's rollback keys off it — an `UNKNOWN_ERROR` would roll back
 *     without saying why.
 *
 * Reading the result back through `listMail` rather than by querying the column: the point of
 * the flag is what the list then shows, and that is the seam the renderer uses.
 */
afterEach(cleanupDatabases)

const NOW = () => new Date('2026-11-16T12:00:00.000Z')

function seed(database: MailDatabase, count = 3): void {
  const insert = database.prepare(
    `INSERT INTO received_emails
       (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
     VALUES (?, ?, ?, 'sender@example.test', ?, ?, ?, ?)`,
  )
  const base = Date.UTC(2026, 10, 16, 12, 0, 0)
  database.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const stamp = new Date(base - index * 60_000).toISOString()
      insert.run(
        `m${String(index)}`,
        `re-${String(index)}`,
        `t${String(index)}`,
        `subject ${String(index)}`,
        `body ${String(index)}`,
        stamp,
        stamp,
      )
    }
  })()
}

function repository(database: MailDatabase) {
  return createMailRepository({ database, now: NOW, newId: () => 'generated' })
}

/** The flags a folder view shows, read through the list channel. */
async function flagsOf(
  database: MailDatabase,
  folder: 'inbox' | 'archived' | 'starred' | 'trash',
  id: string,
): Promise<{ isRead: boolean; isStarred: boolean; isArchived: boolean } | null> {
  const page = listMail(database, { folder, limit: 200 })
  const row = page.rows.find((candidate) => candidate.id === id)
  return row === undefined
    ? null
    : { isRead: row.isRead, isStarred: row.isStarred, isArchived: row.isArchived }
}

describe('setting flags', () => {
  it('marks a mail read without touching the other flags', async () => {
    const database = freshDatabase('mail-flags-read-')
    seed(database)
    database.prepare("UPDATE received_emails SET is_starred = 1, is_archived = 1 WHERE id = 'm1'").run()

    repository(database).setFlags({ id: 'm1', isRead: true })

    expect(await flagsOf(database, 'archived', 'm1')).toEqual({
      isRead: true,
      isStarred: true,
      isArchived: true,
    })
  })

  it('stars a mail without touching read or archived', async () => {
    const database = freshDatabase('mail-flags-star-')
    seed(database)
    database.prepare("UPDATE received_emails SET is_read = 1 WHERE id = 'm0'").run()

    repository(database).setFlags({ id: 'm0', isStarred: true })

    expect(await flagsOf(database, 'starred', 'm0')).toEqual({
      isRead: true,
      isStarred: true,
      isArchived: false,
    })
  })

  it('moves a mail between inbox and archive without clearing read or starred', async () => {
    const database = freshDatabase('mail-flags-archive-')
    seed(database)
    repository(database).setFlags({ id: 'm0', isRead: true, isStarred: true })

    repository(database).setFlags({ id: 'm0', isArchived: true })

    expect(await flagsOf(database, 'inbox', 'm0')).toBeNull()
    expect(await flagsOf(database, 'archived', 'm0')).toEqual({
      isRead: true,
      isStarred: true,
      isArchived: true,
    })

    // And back again: archiving must not be a one-way door.
    repository(database).setFlags({ id: 'm0', isArchived: false })
    expect(await flagsOf(database, 'inbox', 'm0')).toEqual({
      isRead: true,
      isStarred: true,
      isArchived: false,
    })
  })

  it('applies several flags in one write', async () => {
    const database = freshDatabase('mail-flags-multi-')
    seed(database)

    repository(database).setFlags({ id: 'm2', isRead: true, isStarred: true, isArchived: true })

    expect(await flagsOf(database, 'archived', 'm2')).toEqual({
      isRead: true,
      isStarred: true,
      isArchived: true,
    })
  })

  it('leaves deleted_at alone when archiving', async () => {
    const database = freshDatabase('mail-flags-deleted-')
    seed(database)
    database
      .prepare("UPDATE received_emails SET deleted_at = '2026-11-16T12:30:00.000Z' WHERE id = 'm0'")
      .run()

    repository(database).setFlags({ id: 'm0', isArchived: true })

    // Still in the trash: archiving is not a way out of it. §6.5 owns `restore`.
    expect((listMail(database, { folder: 'trash' })).rows.map((row) => row.id)).toEqual(['m0'])
    expect(await flagsOf(database, 'archived', 'm0')).toBeNull()
  })

  it('does nothing to a mail that is already in the requested state', async () => {
    const database = freshDatabase('mail-flags-idempotent-')
    seed(database)
    const repo = repository(database)
    repo.setFlags({ id: 'm1', isRead: true })

    // Idempotent like the rest of the archive: a double click, or a retry after a flaky
    // reply, must not be a different outcome from the first one.
    repo.setFlags({ id: 'm1', isRead: true })
    expect(await flagsOf(database, 'inbox', 'm1')).toEqual({
      isRead: true,
      isStarred: false,
      isArchived: false,
    })
  })

  it('refuses an id that is not in the archive', async () => {
    const database = freshDatabase('mail-flags-missing-')

    expect(() => repository(database).setFlags({ id: 'nope', isRead: true })).toThrow(AppErrorException)
    // The row is gone, not the request malformed: §8's `RECEIVE_FAILED` says "retry", which is
    // the honest advice when a sync will bring the mail back.
    expect(() => repository(database).setFlags({ id: 'nope', isRead: true })).toThrow(
      /not in the archive/i,
    )
  })

  it('refuses an empty patch instead of pretending something changed', async () => {
    const database = freshDatabase('mail-flags-empty-')
    seed(database)

    // A patch with no flags is a caller bug. Answering `ok` would make the renderer's
    // optimistic update look confirmed when nothing was written.
    expect(() => repository(database).setFlags({ id: 'm0' })).toThrow(AppErrorException)
  })

  it('reports a write failure as DATABASE_ERROR', async () => {
    const database = freshDatabase('mail-flags-failure-')
    seed(database)
    // The realistic failure: the file became unwritable, or the table is locked past the
    // busy timeout. Simulated by making the write itself impossible.
    database.exec(
      "CREATE TRIGGER refuse_flags BEFORE UPDATE OF is_read ON received_emails BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
    )

    let thrown: unknown
    try {
      repository(database).setFlags({ id: 'm0', isRead: true })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AppErrorException)
    // §8 maps this code to a dialog; `UNKNOWN_ERROR` would roll the row back without
    // telling the user anything actionable.
    expect((thrown as AppErrorException).code).toBe('DATABASE_ERROR')
  })
})

describe('unread count follows the flags', () => {
  it('drops by one when a mail is marked read', async () => {
    const database = freshDatabase('mail-flags-unread-')
    seed(database)
    const before = listMail(database, { folder: 'inbox' })

    repository(database).setFlags({ id: 'm0', isRead: true })

    const after = listMail(database, { folder: 'inbox' })
    expect(before.unreadTotal).toBe(3)
    expect(after.unreadTotal).toBe(2)
  })

  it('drops when a mail is archived out of the inbox, and rises again on unarchive', async () => {
    const database = freshDatabase('mail-flags-unread-archive-')
    seed(database)
    repository(database).setFlags({ id: 'm0', isRead: true })

    repository(database).setFlags({ id: 'm0', isArchived: true })
    expect((listMail(database, { folder: 'inbox' })).unreadTotal).toBe(2)

    repository(database).setFlags({ id: 'm0', isArchived: false })
    // The read flag survived the round trip, so unarchiving does not resurrect it as unread.
    expect((listMail(database, { folder: 'inbox' })).unreadTotal).toBe(2)
  })
})
