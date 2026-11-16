/**
 * Bench: does search stay under B-08's 200 ms at 10,000 mails?
 *
 * The acceptance criterion is a *p95* against a real 10k-row archive, so this seeds one and
 * times the two paths the ticket names:
 *
 *   - 「发票」 — two characters, so the `LIKE` fallback, which cannot use the trigram index
 *     and therefore scans. This is the slow path by construction and the one the threshold
 *     is really about;
 *   - 3+ characters — the FTS path, which is indexed.
 *
 * Both are exercised through `listMail` rather than by hand-written SQL: the claim is about
 * the channel the user clicks, and a benchmark of a query the app does not run would be a
 * number about nothing. Both a *first page* (nothing filtered yet) and a *deep page* (a
 * cursor well down the result set) are measured, because the keyset only pays off once it is
 * used and a first-page-only number would not show that.
 *
 * Seeds 10,000 rows across four addresses with realistic Chinese bodies, so the index has the
 * shape a real archive has and the `LIKE` scan has something to scan.
 *
 * Usage: pnpm tsx scripts/bench-search.ts [--rows=10000] [--runs=30]
 * Exit code: 0 when every p95 is under the budget, 1 when one is not.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase, openDatabase } from '../src/main/db'
import { listMail } from '../src/main/db/mail.query'
import type { MailQueryInput } from '../src/main/db/mail.query'

/** B-08's budget, in milliseconds. */
const BUDGET_MS = 200

function flag(name: string, fallback: number): number {
  const match = new RegExp(`^--${name}=(\\d+)$`).exec(process.argv.find((arg) => arg.startsWith(`--${name}=`)) ?? '')
  return match === null ? fallback : Number(match[1])
}

const ROWS = flag('rows', 10_000)
const RUNS = flag('runs', 30)

const directory = mkdtempSync(join(tmpdir(), 'resend-search-bench-'))
const database = openDatabase({ path: join(directory, 'database', 'mail.db') })

const ADDRESSES = ['alice@inbox.test', 'bob@inbox.test', 'carol@sub.inbox.test', 'dave@inbox.test'] as const

const SUBJECTS = [
  '本月发票已开具',
  'Weekly invoice digest',
  '报销流程说明',
  'Your receipt for November',
  '请查收附件里的合同',
  'Meeting notes and next steps',
] as const

const BODIES = [
  '请查收本月的发票，明细见附件。如有问题随时回复这封邮件。',
  'the invoicing runs monthly; please find the invoice attached for your records',
  '我们把流程整理成了一份文档，供后续参考。',
  '在此提醒一下下周的评审会，材料已经准备好了。',
  '这是一段较长的正文，用来让全文索引有足够的词可以匹配，也用来检验两字搜索的扫描成本。',
  // A long phrase case: FTS matches a phrase, so the fixture has to contain one contiguously
  // for the multi-character benchmarks to measure a hit rather than a miss.
  '附件里的发票已经完成核对，附件里的发票号与订单一致，可以入账。',
] as const

function seed(): void {
  const insertEmail = database.prepare(
    `INSERT INTO received_emails
       (id, resend_email_id, thread_id, from_address, subject, search_text, received_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertRecipient = database.prepare(
    'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
  )

  const base = Date.UTC(2026, 0, 1)
  database.transaction(() => {
    for (let index = 0; index < ROWS; index += 1) {
      const id = `m${String(index)}`
      // Three mails per minute, so timestamps collide — which is what makes the
      // `(received_at, rowid)` tiebreak the real one and not a formality.
      const receivedAt = new Date(base + Math.floor(index / 3) * 60_000).toISOString()
      insertEmail.run(
        id,
        `re-${id}`,
        `t-${id}`,
        `sender${String(index % 40)}@example.test`,
        SUBJECTS[index % SUBJECTS.length] ?? 'subject',
        BODIES[index % BODIES.length] ?? 'body',
        receivedAt,
        receivedAt,
      )
      insertRecipient.run(id, ADDRESSES[index % ADDRESSES.length] ?? 'alice@inbox.test', 'to')
    }
  })()
}

interface Timing {
  label: string
  p50: number
  p95: number
  max: number
  rows: number
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
  return sorted[index] ?? 0
}

/**
 * Fails a case that found nothing, when it was supposed to find something.
 *
 * A zero-hit benchmark times the *miss* path, which returns immediately on both engines — so
 * a case with a typo'd query would report a beautiful number about a search nobody performs.
 * Measured on the first draft of this script: 「附件里的发票」 returned 0 rows and 0.45 ms,
 * against 11 ms for the same length once the fixture actually contained the phrase.
 */
async function bench(label: string, input: MailQueryInput, expectHits: boolean): Promise<Timing> {
  // One untimed run first: the first call pays SQLite's statement preparation, which is a
  // one-off cost the archive does not pay per search.
  const warm = listMail(database, input)
  if (expectHits && warm.total === 0) {
    throw new Error(
      `benchmark case "${label}" matched nothing: it would measure the miss path, not the search`,
    )
  }
  const samples: number[] = []

  for (let run = 0; run < RUNS; run += 1) {
    const started = performance.now()
    listMail(database, input)
    samples.push(performance.now() - started)
  }

  samples.sort((a, b) => a - b)
  return {
    label,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: samples[samples.length - 1] ?? 0,
    rows: warm.rows.length,
  }
}

async function main(): Promise<void> {
  console.log(`seeding ${String(ROWS)} mails into an in-memory-backed temp archive…`)
  const seededAt = performance.now()
  seed()
  console.log(`seeded in ${(performance.now() - seededAt).toFixed(0)} ms`)
  console.log(`\nruns per case: ${String(RUNS)} · budget for p95: ${String(BUDGET_MS)} ms\n`)

  // A deep cursor: the first page's keyset with nothing filtered is the easy case.
  const deepPage = listMail(database, { folder: 'inbox', query: '发票', limit: 50 })
  const deepCursor = deepPage.nextCursor

  const cases: { label: string; input: MailQueryInput; expectHits: boolean }[] = [
    // B-08's named case: two characters, so the LIKE fallback.
    { label: '「发票」 2 字（LIKE）', input: { folder: 'inbox', query: '发票' }, expectHits: true },
    {
      label: '「发票」 2 字 + 地址',
      input: { folder: 'inbox', query: '发票', address: ADDRESSES[0] },
      expectHits: true,
    },
    // The indexed path.
    { label: '「invoice」7 字（FTS）', input: { folder: 'inbox', query: 'invoice' }, expectHits: true },
    { label: '「请查收」3 字（FTS）', input: { folder: 'inbox', query: '请查收' }, expectHits: true },
    {
      label: '「附件里的发票」6 字（FTS）',
      input: { folder: 'inbox', query: '附件里的发票' },
      expectHits: true,
    },
    // Deliberately no match: this is the worst case for both paths, because neither can stop
    // early. A benchmark that only measured hits would report the easy half.
    { label: '「ZZZZ」无命中 4 字（FTS）', input: { folder: 'inbox', query: 'ZZZZ' }, expectHits: false },
    { label: '「ZZ」无命中 2 字（LIKE 全表）', input: { folder: 'inbox', query: 'ZZ' }, expectHits: false },
    // No query at all, as the control: the cost the list pays before anyone searches.
    { label: '无查询（首页）', input: { folder: 'inbox' }, expectHits: true },
    { label: '无查询 + 地址', input: { folder: 'inbox', address: ADDRESSES[3] }, expectHits: true },
  ]

  if (deepCursor !== null) {
    cases.push({
      label: '「发票」 2 字（游标翻到第 2 页）',
      input: { folder: 'inbox', query: '发票', cursor: deepCursor },
      expectHits: true,
    })
  }

  const timings: Timing[] = []
  for (const entry of cases) timings.push(await bench(entry.label, entry.input, entry.expectHits))

  const width = Math.max(...timings.map((timing) => timing.label.length))
  console.log(
    `${'case'.padEnd(width)} |   rows |     p50 |     p95 |     max | verdict`,
  )
  console.log(`${'-'.repeat(width)}-+--------+---------+---------+---------+---------`)

  let failed = 0
  for (const timing of timings) {
    const ok = timing.p95 < BUDGET_MS
    if (!ok) failed += 1
    console.log(
      `${timing.label.padEnd(width)} | ${String(timing.rows).padStart(6)} | ${timing.p50.toFixed(2).padStart(6)}ms | ${timing.p95.toFixed(2).padStart(6)}ms | ${timing.max.toFixed(2).padStart(6)}ms | ${ok ? 'ok' : 'OVER BUDGET'}`,
    )
  }

  console.log(
    `\n${String(timings.length - failed)}/${String(timings.length)} cases under ${String(BUDGET_MS)} ms p95 at ${String(ROWS)} mails`,
  )
  if (failed > 0) process.exitCode = 1
}

try {
  await main()
} finally {
  closeDatabase(database)
  rmSync(directory, { recursive: true, force: true })
}
