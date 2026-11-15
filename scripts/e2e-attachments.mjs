/**
 * Real-Electron acceptance driver for ticket 08 (attachments downloaded on demand).
 *
 * The unit suites prove the pieces: the sanitiser, the path builder, the state machine and
 * the re-sign flow. This script covers what only the assembled app can show, against the
 * real Resend account:
 *
 *   - `attachment.download` works through the real IPC channel and really fetches bytes;
 *   - the file lands under `<userData>/attachments/<emailId>/`, where `userData` is the
 *     profile the app actually launched with — not a directory a test chose;
 *   - the row ends up `done` with that path, read straight out of SQLite;
 *   - an attachment that was never downloaded refuses `reveal` with `ATTACHMENT_FAILED`,
 *     which is the "保留可重试入口" half of the failure path;
 *   - attachment failure did not change the mail's `sync_status`.
 *
 * **`reveal`'s success path is deliberately not driven here.** It calls
 * `shell.showItemInFolder`, which opens an Explorer window on the user's desktop; a test
 * that pops windows is not something to run unattended. That half is asserted in
 * `tests/core/attachments.test.ts` with an injected shell, where the *absence* of any
 * other shell call is the thing being checked anyway.
 *
 * The key is read from `.env.local` and never printed.
 *
 * Usage: node scripts/e2e-attachments.mjs [--keep]
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createResults, launch, loadLocalKey, sleep, stopGracefully, waitFor } from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const { record, finish } = createResults()
const requireFromScript = createRequire(import.meta.url)

const realKey = loadLocalKey()

/** Calls one channel and returns the parsed envelope. */
async function invoke(cdp, channel, payload) {
  const expression =
    payload === undefined
      ? `(async () => JSON.stringify(await window.api.${channel}()))()`
      : `(async () => JSON.stringify(await window.api.${channel}(${JSON.stringify(payload)})))()`
  const raw = await cdp.evaluate(expression)
  return JSON.parse(raw)
}

async function configureKey(cdp, key) {
  let parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  for (
    let attempt = 0;
    attempt < 2 && parsed?.ok === false && parsed.error?.code === 'NETWORK_ERROR';
    attempt += 1
  ) {
    await sleep(1200)
    parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  }
  if (parsed?.ok === true) {
    await cdp.evaluate('location.reload(); true')
    await sleep(1500)
  }
  return parsed
}

/** Reads attachment rows with the app's own driver, read-only. */
function readAttachmentRows(profileDir) {
  const path = join(profileDir, 'database', 'mail.db')
  const Database = requireFromScript('better-sqlite3')
  const database = new Database(path, { readonly: true })
  try {
    return database
      .prepare(
        `SELECT a.id, a.email_id, a.resend_attachment_id, a.filename, a.size, a.content_type,
                a.local_path, a.download_status, a.error_message,
                e.sync_status
           FROM attachments a
           JOIN received_emails e ON e.id = a.email_id
          ORDER BY a.created_at ASC`,
      )
      .all()
  } finally {
    database.close()
  }
}

/** Every regular file under `directory`, recursively. */
function listFiles(directory) {
  if (!existsSync(directory)) return []
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...listFiles(path))
    else if (statSync(path).isFile()) found.push(path)
  }
  return found
}

const profiles = []

function newProfile() {
  const directory = mkdtempSync(join(tmpdir(), 'resend-attach-'))
  profiles.push(directory)
  return directory
}

function cleanup() {
  for (const directory of profiles) {
    if (keep) {
      console.log(`profile kept: ${directory}`)
      continue
    }
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Windows can hold a profile briefly after exit; leaving it is harmless.
    }
  }
}

async function main() {
  if (realKey === null) {
    console.log('SKIP  no RESEND_API_KEY in .env.local: the real-account half cannot run')
    record('real key present', false, 'no key in .env.local')
    finish()
    return
  }
  record('real key present', true)

  const profile = newProfile()
  console.log('\n--- launch: configure the key, sync, then download an attachment')
  const app = await launch(profile)

  const saved = await configureKey(app.cdp, realKey)
  record(
    'credential accepted',
    saved?.ok === true && saved.data?.verified === true,
    JSON.stringify(saved?.error ?? ''),
  )

  // Wait for a round to finish so the attachment rows exist before reading them.
  await waitFor(
    async () => {
      const status = await invoke(app.cdp, 'sync.status')
      return status?.ok === true && status.data.state !== 'syncing' ? status.data : null
    },
    { timeoutMs: 150_000, what: 'the launch round to finish' },
  )

  const rows = await waitFor(
    async () => {
      const found = readAttachmentRows(profile)
      return found.length > 0 ? found : null
    },
    { timeoutMs: 60_000, what: 'an attachment row' },
  )

  record('the archive holds attachment metadata', rows.length > 0, `${rows.length} row(s)`)
  record(
    'every attachment starts pending with no path',
    rows.every((row) => row.download_status === 'pending' && row.local_path === null),
    rows.map((row) => row.download_status).join(','),
  )
  record(
    'the metadata carries a real type and size',
    rows.some((row) => (row.content_type ?? '').length > 0 && (row.size ?? 0) > 0),
    rows
      .slice(0, 3)
      .map((row) => `${row.content_type ?? 'unknown'}/${String(row.size ?? 0)}`)
      .join(' '),
  )
  record(
    'attachments landing did not make any mail incomplete',
    rows.every((row) => row.sync_status === 'complete'),
    rows.map((row) => row.sync_status).join(','),
  )

  // An ordinary file, not an inline image: `reveal` is for files the user saves.
  const target =
    rows.find((row) => row.download_status === 'pending' && (row.size ?? 0) > 0) ?? rows[0]
  if (target === undefined) {
    record('an attachment to download', false, 'no rows to download')
    await stopGracefully(app)
    cleanup()
    finish()
    return
  }

  // ---------------------------------------------------- reveal refuses before download
  const earlyReveal = await invoke(app.cdp, 'attachment.reveal', { attachmentId: target.id })
  record(
    'reveal refuses an attachment that was never downloaded',
    earlyReveal?.ok === false && earlyReveal.error?.code === 'ATTACHMENT_FAILED',
    `code=${earlyReveal?.error?.code}`,
  )

  // ----------------------------------------------------------------- download it for real
  const download = await invoke(app.cdp, 'attachment.download', { attachmentId: target.id })
  record(
    'download answered a local path',
    download?.ok === true && typeof download.data?.localPath === 'string',
    JSON.stringify(download?.error ?? ''),
  )

  if (download?.ok !== true) {
    await stopGracefully(app)
    cleanup()
    finish()
    return
  }

  const localPath = download.data.localPath
  const attachmentsRoot = join(profile, 'attachments')
  const expectedDirectory = join(attachmentsRoot, target.email_id)

  record('the file exists on disk', existsSync(localPath), localPath ? 'present' : 'missing')
  record(
    'it landed under <userData>/attachments/<emailId>/',
    resolve(localPath).startsWith(resolve(expectedDirectory)),
    `directory matches: ${resolve(localPath).startsWith(resolve(expectedDirectory))}`,
  )
  record(
    'the filename is prefixed with the provider attachment id',
    basename(localPath).startsWith(`${target.resend_attachment_id}-`),
    `prefix present: ${basename(localPath).startsWith(`${target.resend_attachment_id}-`)}`,
  )

  const bytes = existsSync(localPath) ? statSync(localPath).size : -1
  record(
    'the bytes match the declared size',
    bytes > 0 && bytes === (target.size ?? -2),
    `${String(bytes)} vs ${String(target.size)}`,
  )

  // ---------------------------------------------------------------- the row is updated
  const after = readAttachmentRows(profile).find((row) => row.id === target.id)
  record(
    'the row moved to done and records that path',
    after?.download_status === 'done' && after?.local_path === localPath,
    `status=${after?.download_status}`,
  )
  record(
    'a successful download cleared any error message',
    after?.error_message === null,
    String(after?.error_message),
  )

  // Downloading twice is the "click again" case; it must not make a second file.
  const before = listFiles(attachmentsRoot).length
  const again = await invoke(app.cdp, 'attachment.download', { attachmentId: target.id })
  const afterCount = listFiles(attachmentsRoot).length
  record(
    'downloading again reuses the recorded file',
    again?.ok === true && again.data?.localPath === localPath && afterCount === before,
    `${String(before)} -> ${String(afterCount)} file(s)`,
  )

  // ------------------------------------------------------- a second row is independent
  const other = rows.find((row) => row.id !== target.id)
  if (other !== undefined) {
    record(
      'another attachment is still pending after the first downloaded',
      readAttachmentRows(profile).find((row) => row.id === other.id)?.download_status ===
        'pending',
      'independent rows',
    )
  }

  await stopGracefully(app)
  cleanup()
  finish()
}

await main()
