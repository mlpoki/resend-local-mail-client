/**
 * Decomposes arrival latency into its two independent parts.
 *
 * The app only controls one of them:
 *
 *   send ──(Resend delivery, not ours)──> visible on the API ──(poll)──> rowed locally
 *
 * A single "send → rowed" number conflates them, and the first version of this script
 * showed why that matters: the same 60s configuration produced 13s, 76s and ">180s"
 * across runs, because Resend's own delivery time varies by a minute or more. Blaming
 * the poller for that would be wrong, and excusing it would be worse.
 *
 * So this measures `pollLatency = rowed - visibleOnApi` directly: the app's true
 * contribution. That is what a poll interval can actually bound, and what the ticket's
 * "入库" claim is about.
 *
 * Usage: node scripts/measure-latency.mjs [--keep]
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, loadLocalKey, sleep, stopGracefully, waitFor } from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const requireFromScript = createRequire(import.meta.url)
const key = loadLocalKey()

const DOMAIN = process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia'
const FROM = `probe@${DOMAIN}`

/** Sends one probe mail; returns its subject, which is the join key everywhere. */
async function sendProbe() {
  const { Resend } = requireFromScript('resend')
  const resend = new Resend(key)
  const marker = `latency-${String(Date.now())}`
  const subject = `${marker} probe`
  const result = await resend.emails.send({
    from: FROM,
    to: `${marker}@${DOMAIN}`,
    subject,
    text: `body for ${marker}`,
  })
  if (result.error) throw new Error(`send failed: ${result.error.name} ${result.error.message}`)
  return subject
}

/**
 * Polls the Resend API directly for the subject.
 *
 * Deliberately *not* the app: this tells us when the mail became available to any
 * poller, which is the boundary between Resend's job and ours.
 */
async function waitForOnApi(subject, deadline) {
  const { Resend } = requireFromScript('resend')
  const resend = new Resend(key)
  while (Date.now() < deadline) {
    const page = await resend.emails.receiving.list({ limit: 20 })
    if (page.error) throw new Error(`list failed: ${page.error.message}`)
    const hit = page.data.data.find((item) => item.subject === subject)
    if (hit !== undefined) return Date.now()
    await sleep(500)
  }
  return null
}

/** Local row time, read straight from the archive. */
function rowedAt(profileDir, subject) {
  const database = requireFromScript('better-sqlite3')(
    join(profileDir, 'database', 'mail.db'),
    { readonly: true },
  )
  try {
    const row = database
      .prepare('SELECT created_at FROM received_emails WHERE subject = ?')
      .get(subject)
    return row === undefined ? null : Date.parse(row.created_at)
  } finally {
    database.close()
  }
}

async function measure(profile, seconds) {
  const app = await launch(profile)
  await sleep(2500)
  await app.cdp.evaluate(
    `(async () => JSON.stringify(await window.api.credential.set({ apiKey: ${JSON.stringify(key)} })))()`,
  )
  await app.cdp.evaluate('location.reload(); true')
  await sleep(2000)
  await waitFor(async () => await app.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'inbox',
  })
  // **Both** intervals are pinned, not just the visible one.
  //
  // The scheduler polls at `pollBackgroundSeconds` when the window is unfocused, and an
  // Electron window launched by a script is often not focused. Leaving that at its 300s
  // default made earlier runs of this script report 109s and "never rowed" for the same
  // configuration that measured ~10s when focused — a measurement artefact that reads
  // exactly like a product bug.
  const patch =
    seconds === null
      ? { pollBackgroundSeconds: 10 }
      : { pollVisibleSeconds: seconds, pollBackgroundSeconds: seconds }
  await app.cdp.evaluate(
    `(async () => JSON.stringify(await window.api.settings.set({ patch: ${JSON.stringify(patch)} })))()`,
  )

  const sentAt = Date.now()
  const subject = await sendProbe()

  const apiAt = await waitForOnApi(subject, sentAt + 240_000)
  if (apiAt === null) {
    console.log(`\n[poll=${String(seconds)}s] never became visible on the API within 240s`)
    await stopGracefully(app)
    return { seconds, visible: false }
  }

  const deadline = apiAt + 180_000
  let localAt = null
  while (Date.now() < deadline) {
    localAt = rowedAt(profile, subject)
    if (localAt !== null) break
    await sleep(250)
  }

  await stopGracefully(app)

  if (localAt === null) {
    console.log(
      `\n[poll=${String(seconds)}s] visible on API at +${String(apiAt - sentAt)}ms but never rowed`,
    )
    return { seconds, visible: true, pollLatency: null, delivery: apiAt - sentAt }
  }

  const delivery = apiAt - sentAt
  const pollLatency = localAt - apiAt
  console.log(`\n[poll=${String(seconds)}s]`)
  console.log(`  Resend delivery (not ours): ${String(delivery)} ms`)
  console.log(`  poll → rowed (ours):        ${String(pollLatency)} ms`)
  return { seconds, visible: true, delivery, pollLatency }
}

/** The configuration's name in the report; `null` means "whatever ships". */
function label(seconds) {
  return seconds === null ? 'shipped default' : `poll=${String(seconds)}s`
}

if (key === null) {
  console.log('SKIP: no RESEND_API_KEY')
  process.exit(0)
}

const profiles = []
const results = []
try {
  // `null` = whatever the app ships with, which is the number §9 is judged on.
  for (const seconds of [null, 60]) {
    const profile = mkdtempSync(join(tmpdir(), `resend-lat-${String(seconds ?? 'default')}-`))
    profiles.push(profile)
    results.push(await measure(profile, seconds))
  }

  console.log('\n--- summary (poll latency is the part the interval bounds) ---')
  for (const result of results) {
    if (result.visible === false) {
      console.log(`  ${label(result.seconds)} → API never saw it`)
      continue
    }
    console.log(
      `  ${label(result.seconds)} → poll latency ${
        result.pollLatency === null ? 'never rowed' : `${String(result.pollLatency)} ms`
      } (delivery was ${String(result.delivery)} ms)`,
    )
  }
  const bounded = results.filter((r) => typeof r.pollLatency === 'number')
  if (bounded.length > 0) {
    console.log(
      `  worst observed poll latency: ${String(Math.max(...bounded.map((r) => r.pollLatency)))} ms`,
    )
  }
} finally {
  for (const directory of profiles) {
    if (keep) {
      console.log(`kept ${directory}`)
      continue
    }
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {}
  }
}
