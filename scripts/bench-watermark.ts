/**
 * Throwaway bench: how does the per-round bookkeeping scale with archive size?
 *
 * The question under test: does existing history affect ingesting *later* mail?
 * Correctness-wise the watermark streak is designed so it should not (ADR-0003 stops the
 * scan after 3 consecutive known ids). Cost-wise, `knownIds()` reads the whole table on
 * every round — so this measures that, at sizes the app will actually reach.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase, openDatabase } from '../src/main/db'
import { createMailRepository } from '../src/main/db/mail.repo'
import { planAfterPage } from '../src/main/core/sync/watermark'

const directory = mkdtempSync(join(tmpdir(), 'resend-bench-'))
const database = openDatabase({ path: join(directory, 'database', 'mail.db') })
const repository = createMailRepository({ database, now: () => new Date() })

const insert = database.prepare(
  `INSERT INTO received_emails
     (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
)

// Additive: each call tops the table up to `total`, so ids stay unique across steps.
function seed(total: number): void {
  const existing = (database.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as {
    n: number
  }).n
  if (existing >= total) return
  const stamp = new Date('2026-11-14T12:00:00.000Z').toISOString()
  database.transaction(() => {
    for (let i = existing; i < total; i += 1) {
      const id = `local-${String(i)}`
      insert.run(id, `re-${String(i)}`, id, 'a@b.test', `subject ${String(i)}`, 'body', stamp, stamp)
    }
  })()
}

function time(fn: () => unknown): number {
  const t0 = performance.now()
  fn()
  return performance.now() - t0
}

console.log('rows | knownIds() | planAfterPage(1 page) | rows a page holds')
for (const total of [100, 1_000, 10_000, 50_000]) {
  seed(total)

  // The three calls below are what one sync round pays before it fetches anything.
  const ids = time(() => repository.knownIds())
  const known = repository.knownIds()
  const page = Array.from({ length: 50 }, (_u, i) => ({ id: `re-${String(total - 1 - i)}` }))
  const plan = time(() => planAfterPage({ knownStreak: 0, knownIds: known, full: false }, page, true))

  console.log(
    `${String(total).padStart(6)} | ${ids.toFixed(2).padStart(9)}ms | ${plan.toFixed(3).padStart(20)}ms | idle`,
  )
}

// And the steady-state shape: with history fully known, a round should stop on page 1.
const known = repository.knownIds()
const stopped = planAfterPage({ knownStreak: 0, knownIds: known, full: false }, [{ id: 're-49999' }, { id: 're-49998' }, { id: 're-49997' }], true)
console.log('\nsteady state: stops after', stopped.consumed, 'item(s), reason =', stopped.reason)

// The documented gap: a new mail arriving *below* the watermark window.
const older = planAfterPage(
  { knownStreak: 0, knownIds: known, full: false },
  [{ id: 're-49999' }, { id: 're-49998' }, { id: 're-49997' }, { id: 're-brand-new' }],
  true,
)
console.log('new id below 3 known:', older.newIds.includes('re-brand-new') ? 'reached' : 'MISSED until daily full')

database.close
closeDatabase(database)
rmSync(directory, { recursive: true, force: true })
