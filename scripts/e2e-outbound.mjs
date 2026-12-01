/**
 * Real-Electron acceptance driver for ticket 12 (drafts, send, sent page, unknown).
 *
 * Uses a real Electron window over CDP (`scripts/lib/electron-harness.mjs`) and
 * the `RESEND_API_KEY` from `.env.local` (never printed) to verify:
 *   1. Real draft persistence, in-place update without regenerating idempotency_key,
 *      per-kind recipient rows (to/cc/bcc), empty recipient rejection, and
 *      DOMAIN_NOT_VERIFIED enforcement.
 *   2. Real email send to Resend's official test address (`delivered@resend.dev`)
 *      writing `resend_email_id`, `accepted_at`, and `audit_logs` (without body/key).
 *   3. Sent page UI (`Outbound.vue`) status copy for all 5 states + manual accept,
 *      two-line accepted/delivered timestamps (`未知` before delivery events),
 *      secondary confirmation for both unknown actions, and resend creating a new
 *      record while keeping the original `unknown`.
 *   4. Startup downgrade of stale `sending` rows to `unknown` with `system` audit,
 *      5xx -> `unknown` with zero retries, and `ECONNREFUSED` -> 3 retries then `failed`.
 *
 * Usage: node scripts/e2e-outbound.mjs [--keep]
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createResults,
  launch,
  loadLocalKey,
  sleep,
  stopGracefully,
  waitFor,
} from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const { record, finish } = createResults()
const Database = createRequire(import.meta.url)('better-sqlite3')

const realKey = loadLocalKey()
const profiles = []

function createProfile() {
  const profile = mkdtempSync(join(tmpdir(), 'resend-outbound-'))
  profiles.push(profile)
  return profile
}

async function waitForShell(cdp) {
  return waitFor(
    async () => {
      const state = await cdp.evaluate(`({
        inbox: document.querySelector('#inbox-title') !== null,
        onboarding: document.querySelector('#onboarding-title') !== null,
      })`)
      return state.inbox || state.onboarding ? state : null
    },
    { what: 'the app shell' },
  )
}

async function skipOnboardingIfShown(cdp) {
  const state = await waitForShell(cdp)
  if (!state.onboarding) return
  await cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
  await waitFor(() => cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'inbox after skipping onboarding',
  })
}

async function setCredential(cdp, key) {
  let parsed
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = await cdp.evaluate(
      `(async () => JSON.stringify(await window.api.credential.set({ apiKey: ${JSON.stringify(key)} })))()`,
    )
    parsed = JSON.parse(raw)
    if (parsed.ok || parsed.error?.code !== 'NETWORK_ERROR') return parsed
    await sleep(1200)
  }
  return parsed
}

async function ipcCall(cdp, expr) {
  const raw = await cdp.evaluate(`(async () => JSON.stringify(${expr}))()`)
  return JSON.parse(raw)
}

function withDb(dbPath, fn) {
  const db = new Database(dbPath)
  try {
    db.pragma('foreign_keys = ON')
    return fn(db)
  } finally {
    db.close()
  }
}

async function startStub503() {
  let hits = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/emails') {
        hits += 1
      }
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ statusCode: 503, name: 'internal_server_error', message: 'Stub 503' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getHits: () => hits,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

if (!realKey) {
  record('本地 .env.local 存在 RESEND_API_KEY', false, '未找到 RESEND_API_KEY')
  finish()
  process.exit(1)
}

const profileDir = createProfile()
const dbPath = join(profileDir, 'database', 'mail.db')
let handle = null
let stubServer = null

try {
  // ---------------------------------------------------------------- Run 1: Real Resend API
  handle = await launch(profileDir)
  await skipOnboardingIfShown(handle.cdp)

  const credResult = await setCredential(handle.cdp, realKey)
  record('Run 1: 配置真实 RESEND_API_KEY', credResult.ok === true, credResult.error?.code ?? '')
  if (!credResult.ok) throw new Error(`credential.set failed: ${credResult.error?.code}`)

  const domainRes = await ipcCall(handle.cdp, 'await window.api.domain.list()')
  const sendableDomain = (domainRes.data ?? []).find((d) => d.canSend && d.status === 'verified')
  record(
    'Run 1: 账户下存在已验证且可发信域名',
    sendableDomain !== undefined,
    sendableDomain ? sendableDomain.name : '未找到 verified + canSend 域名',
  )
  if (!sendableDomain) throw new Error('No verified sendable domain found on Resend account')

  const fromAddr = `e2e-ticket12@${sendableDomain.name}`

  // 1. Empty recipients rejected
  const emptyDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      from: fromAddr,
      to: [],
      subject: 'Empty recipients',
    })})`,
  )
  record(
    '空收件人草稿被拒绝 (INVALID_ARGUMENT)',
    emptyDraft.ok === false && emptyDraft.error?.code === 'INVALID_ARGUMENT',
    JSON.stringify(emptyDraft.error ?? {}),
  )

  // 2. Unverified domain returns DOMAIN_NOT_VERIFIED
  const unverifiedDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      from: 'sender@unverified-e2e.invalid',
      to: ['delivered@resend.dev'],
      subject: 'Unverified domain test',
      text: 'Should not send',
    })})`,
  )
  const unverifiedSend = await ipcCall(
    handle.cdp,
    `await window.api.outbound.send(${JSON.stringify({ id: unverifiedDraft.data.id })})`,
  )
  record(
    '域名不可发返回 DOMAIN_NOT_VERIFIED',
    unverifiedSend.ok === false && unverifiedSend.error?.code === 'DOMAIN_NOT_VERIFIED',
    JSON.stringify(unverifiedSend.error ?? {}),
  )

  // 3. Draft save, in-place update keeping idempotency_key, to/cc/bcc split
  const secretMarker = `TICKET12_SECRET_BODY_${Date.now()}`
  const createdDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      from: fromAddr,
      to: ['delivered@resend.dev'],
      cc: ['delivered+cc@resend.dev'],
      bcc: ['delivered+bcc@resend.dev'],
      subject: 'Ticket 12 E2E v1',
      text: secretMarker,
    })})`,
  )
  const draftId = createdDraft.data?.id
  const updatedDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      id: draftId,
      from: fromAddr,
      to: ['delivered@resend.dev'],
      cc: ['delivered+cc@resend.dev'],
      bcc: ['delivered+bcc@resend.dev'],
      subject: 'Ticket 12 E2E v2',
      text: secretMarker,
    })})`,
  )

  const dbDraftCheck = withDb(dbPath, (db) => {
    const row = db
      .prepare('SELECT id, subject, status, idempotency_key FROM outbound_emails WHERE id = ?')
      .get(draftId)
    const recips = db
      .prepare('SELECT address, kind FROM outbound_recipients WHERE outbound_id = ? ORDER BY kind, address')
      .all(draftId)
    return { row, recips }
  })
  record(
    '草稿落库、幂等键保持 send:<id>、to/cc/bcc 分行存储',
    updatedDraft.data?.id === draftId &&
      dbDraftCheck.row?.status === 'draft' &&
      dbDraftCheck.row?.subject === 'Ticket 12 E2E v2' &&
      dbDraftCheck.row?.idempotency_key === `send:${draftId}` &&
      dbDraftCheck.recips.length === 3,
    JSON.stringify(dbDraftCheck),
  )

  // 4. Real send via Resend API
  const realSend = await ipcCall(
    handle.cdp,
    `await window.api.outbound.send(${JSON.stringify({ id: draftId })})`,
  )
  const dbSentCheck = withDb(dbPath, (db) => {
    const row = db
      .prepare(
        'SELECT id, status, resend_email_id, accepted_at, delivered_at FROM outbound_emails WHERE id = ?',
      )
      .get(draftId)
    const audit = db
      .prepare('SELECT action, actor, target, result FROM audit_logs WHERE action = ? AND target = ?')
      .all('outbound.send', draftId)
    const allAudit = db.prepare('SELECT * FROM audit_logs').all()
    return { row, audit, allAudit }
  })

  const logsDir = join(profileDir, 'logs')
  const logContents = existsSync(logsDir)
    ? readdirSync(logsDir)
        .map((f) => readFileSync(join(logsDir, f), 'utf8'))
        .join('\n')
    : ''

  record(
    '真发送成功写 resend_email_id + accepted_at + audit_logs（不含正文与 Key）',
    realSend.ok === true &&
      realSend.data?.status === 'accepted' &&
      typeof dbSentCheck.row?.resend_email_id === 'string' &&
      dbSentCheck.row.resend_email_id.length > 0 &&
      typeof dbSentCheck.row?.accepted_at === 'string' &&
      dbSentCheck.row.delivered_at === null &&
      dbSentCheck.audit.length === 1 &&
      dbSentCheck.audit[0].actor === 'user' &&
      dbSentCheck.audit[0].result === 'ok' &&
      !JSON.stringify(dbSentCheck.allAudit).includes(secretMarker) &&
      !JSON.stringify(dbSentCheck.allAudit).includes(realKey) &&
      !logContents.includes(secretMarker) &&
      !logContents.includes(realKey),
    JSON.stringify({ status: realSend.data?.status, resendId: dbSentCheck.row?.resend_email_id }),
  )

  // 5. Sent Page UI: 5 statuses, two-line accepted/delivered, manual accept & resend with confirmation
  withDb(dbPath, (db) => {
    const t = new Date('2026-12-01T10:00:00.000Z').toISOString()
    const ins = db.prepare(
      `INSERT INTO outbound_emails (
         id, resend_email_id, from_address, subject, text_body, status, idempotency_key,
         error_code, error_message, created_at
       ) VALUES (?, NULL, ?, ?, 'Body', ?, ?, ?, ?, ?)`,
    )
    const insRecip = db.prepare(
      `INSERT INTO outbound_recipients (outbound_id, address, kind) VALUES (?, 'delivered@resend.dev', 'to')`,
    )
    ins.run('e2e-row-draft', fromAddr, 'UI Draft', 'draft', 'send:e2e-row-draft', null, null, t)
    insRecip.run('e2e-row-draft')
    ins.run('e2e-row-sending', fromAddr, 'UI Sending', 'sending', 'send:e2e-row-sending', null, null, t)
    insRecip.run('e2e-row-sending')
    ins.run('e2e-row-failed', fromAddr, 'UI Failed', 'failed', 'send:e2e-row-failed', 'INVALID_ARGUMENT', 'Bad address', t)
    insRecip.run('e2e-row-failed')
    ins.run('e2e-unk-accept', fromAddr, 'UI Unknown Accept', 'unknown', 'send:e2e-unk-accept', 'NETWORK_ERROR', 'Timeout', t)
    insRecip.run('e2e-unk-accept')
    ins.run('e2e-unk-resend', fromAddr, 'UI Unknown Resend', 'unknown', 'send:e2e-unk-resend', 'UNKNOWN_ERROR', '503', t)
    insRecip.run('e2e-unk-resend')
  })

  await handle.cdp.evaluate(`document.querySelector('[data-testid="tab-outbound"]').click(); true`)
  await waitFor(() => handle.cdp.evaluate(`document.querySelector('[data-testid="outbound-page"]') !== null`), {
    what: 'outbound page',
  })
  await handle.cdp.evaluate(`document.querySelector('[data-testid="outbound-refresh"]').click(); true`)
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-resend"]') !== null`,
      ),
    { what: 'seeded outbound rows in UI' },
  )

  const uiStatusCheck = await handle.cdp.evaluate(`(() => {
    const text = (id, sel) =>
      document.querySelector('[data-testid="outbound-row"][data-outbound-id="' + id + '"] ' + sel)?.textContent?.trim() ?? null;
    return {
      draft: text('e2e-row-draft', '[data-testid="outbound-status"]'),
      sending: text('e2e-row-sending', '[data-testid="outbound-status"]'),
      accepted: text('` + draftId + `', '[data-testid="outbound-status"]'),
      acceptedTime: text('` + draftId + `', '[data-testid="outbound-accepted-at"]'),
      deliveredTime: text('` + draftId + `', '[data-testid="outbound-delivered-at"]'),
      unknown: text('e2e-unk-accept', '[data-testid="outbound-status"]'),
      failed: text('e2e-row-failed', '[data-testid="outbound-status"]'),
    };
  })()`)

  record(
    '已发送页五种状态各自文案，且 accepted 与投递时间分列（无事件显示「未知」）',
    uiStatusCheck.draft === '草稿' &&
      uiStatusCheck.sending === '发送中' &&
      uiStatusCheck.accepted === '已接受' &&
      uiStatusCheck.unknown === '结果未知' &&
      uiStatusCheck.failed === '发送失败' &&
      !uiStatusCheck.acceptedTime?.includes('未知') &&
      uiStatusCheck.deliveredTime?.includes('未知'),
    JSON.stringify(uiStatusCheck),
  )

  // Manual accept: check cancel then confirm
  await handle.cdp.evaluate(`(() => {
    const row = document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"]');
    row.querySelector('[data-testid="outbound-action-accept"]').click();
    return true;
  })()`)
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"] [data-testid="outbound-confirm-dialog"]') !== null`,
      ),
    { what: 'manual accept confirmation dialog' },
  )
  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"] [data-testid="outbound-confirm-cancel"]').click(); true`,
  )
  const afterCancelStatus = withDb(
    dbPath,
    (db) => db.prepare('SELECT status FROM outbound_emails WHERE id = ?').get('e2e-unk-accept').status,
  )

  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"] [data-testid="outbound-action-accept"]').click(); true`,
  )
  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"] [data-testid="outbound-confirm-submit"]').click(); true`,
  )
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-accept"] [data-testid="outbound-status"]')?.textContent?.trim() === '接受（人工确认）'`,
      ),
    { what: 'UI updated to 接受（人工确认）' },
  )

  const manualRow = withDb(dbPath, (db) =>
    db
      .prepare('SELECT status, resend_email_id, error_code, accepted_at FROM outbound_emails WHERE id = ?')
      .get('e2e-unk-accept'),
  )
  record(
    '人工接受需二次确认，落 accepted + 空 ID + MANUAL_ACCEPTED 且显示「接受（人工确认）」',
    afterCancelStatus === 'unknown' &&
      manualRow.status === 'accepted' &&
      manualRow.resend_email_id === null &&
      manualRow.error_code === 'MANUAL_ACCEPTED' &&
      typeof manualRow.accepted_at === 'string',
    JSON.stringify(manualRow),
  )

  // Resend unknown via UI: secondary confirm -> new real accepted row, old row stays unknown
  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-resend"] [data-testid="outbound-action-resend"]').click(); true`,
  )
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-resend"] [data-testid="outbound-confirm-dialog"]') !== null`,
      ),
    { what: 'resend confirmation dialog' },
  )
  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-resend"] [data-testid="outbound-confirm-submit"]').click(); true`,
  )
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="outbound-row"][data-outbound-id="e2e-unk-resend"] [data-testid="outbound-confirm-dialog"]') === null`,
      ),
    { what: 'resend completion in UI', timeoutMs: 25000 },
  )

  const resendCheck = withDb(dbPath, (db) => {
    const oldRow = db
      .prepare('SELECT status, idempotency_key FROM outbound_emails WHERE id = ?')
      .get('e2e-unk-resend')
    const newRow = db
      .prepare(
        `SELECT id, status, resend_email_id, idempotency_key
         FROM outbound_emails
         WHERE subject = 'UI Unknown Resend' AND id != 'e2e-unk-resend'`,
      )
      .get()
    return { oldRow, newRow }
  })
  record(
    '重发二次确认后生成新记录且旧记录保持 unknown、幂等键不同',
    resendCheck.oldRow?.status === 'unknown' &&
      resendCheck.newRow?.status === 'accepted' &&
      typeof resendCheck.newRow?.resend_email_id === 'string' &&
      resendCheck.newRow?.idempotency_key !== resendCheck.oldRow?.idempotency_key,
    JSON.stringify(resendCheck),
  )

  await stopGracefully(handle)
  handle = null
  await sleep(300)

  // ---------------------------------------------------------------- Run 2: Startup downgrade + 503 unknown
  // Note: `e2e-row-sending` seeded above is still `sending` in `dbPath`.
  stubServer = await startStub503()
  process.env.RESEND_BASE_URL = stubServer.baseUrl

  handle = await launch(profileDir)
  await skipOnboardingIfShown(handle.cdp)

  const downgradeCheck = withDb(dbPath, (db) => {
    const row = db.prepare('SELECT status FROM outbound_emails WHERE id = ?').get('e2e-row-sending')
    const audit = db
      .prepare('SELECT actor, result FROM audit_logs WHERE action = ? AND target = ?')
      .get('outbound.startupDowngrade', 'e2e-row-sending')
    return { row, audit }
  })
  record(
    '启动时将残留 sending 降级为 unknown 并写 system 审计',
    downgradeCheck.row?.status === 'unknown' &&
      downgradeCheck.audit?.actor === 'system' &&
      downgradeCheck.audit?.result === 'ok',
    JSON.stringify(downgradeCheck),
  )

  const stubDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      from: fromAddr,
      to: ['delivered@resend.dev'],
      subject: 'Stub 503 test',
      text: 'Body',
    })})`,
  )
  const stubSend = await ipcCall(
    handle.cdp,
    `await window.api.outbound.send(${JSON.stringify({ id: stubDraft.data.id })})`,
  )
  const stubDbStatus = withDb(
    dbPath,
    (db) => db.prepare('SELECT status FROM outbound_emails WHERE id = ?').get(stubDraft.data.id).status,
  )
  record(
    '5xx 落入 unknown 且不重试',
    stubSend.ok === true &&
      stubSend.data?.status === 'unknown' &&
      stubDbStatus === 'unknown' &&
      stubServer.getHits() === 1,
    JSON.stringify({ send: stubSend.data, hits: stubServer.getHits() }),
  )

  await stopGracefully(handle)
  handle = null
  await stubServer.close()
  stubServer = null
  await sleep(300)

  // ---------------------------------------------------------------- Run 3: ECONNREFUSED -> retry 3x -> failed
  // `process.env.RESEND_BASE_URL` still points to the now-closed loopback port.
  handle = await launch(profileDir)
  await skipOnboardingIfShown(handle.cdp)

  const refusedDraft = await ipcCall(
    handle.cdp,
    `await window.api.outbound.draft(${JSON.stringify({
      from: fromAddr,
      to: ['delivered@resend.dev'],
      subject: 'ECONNREFUSED test',
      text: 'Body',
    })})`,
  )
  const startedAt = Date.now()
  const refusedSend = await ipcCall(
    handle.cdp,
    `await window.api.outbound.send(${JSON.stringify({ id: refusedDraft.data.id })})`,
  )
  const elapsedMs = Date.now() - startedAt
  const refusedDbRow = withDb(
    dbPath,
    (db) =>
      db
        .prepare('SELECT status, error_code, error_message FROM outbound_emails WHERE id = ?')
        .get(refusedDraft.data.id),
  )
  record(
    'ECONNREFUSED 重试 3 次后落 failed（总耗时 >= 5s 退避）',
    refusedSend.ok === true &&
      refusedSend.data?.status === 'failed' &&
      refusedDbRow.status === 'failed' &&
      refusedDbRow.error_code === 'NETWORK_ERROR' &&
      elapsedMs >= 5000,
    JSON.stringify({ elapsedMs, dbRow: refusedDbRow }),
  )

  await stopGracefully(handle)
  handle = null
} catch (error) {
  record('脚本执行无异常', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  delete process.env.RESEND_BASE_URL
  if (handle) await stopGracefully(handle).catch(() => {})
  if (stubServer) await stubServer.close().catch(() => {})
  if (!keep) {
    for (const dir of profiles) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Ignore transient Windows file lock on teardown
      }
    }
  }
}

finish()
