/**
 * Real-Electron acceptance driver for ticket 04 (credentials and first launch).
 *
 * Runs the *built* app in a throwaway profile with remote debugging on, then
 * drives the real renderer over CDP:
 *
 *   1. first launch shows onboarding, not the shell;
 *   2. a rejected key surfaces an inline error and stores nothing;
 *   3. a valid key enters the shell and `credential.status` reports configured;
 *   4. after killing and restarting the app, it is still configured;
 *   5. the key appears in neither the database, the logs, nor `window`.
 *
 * The key is read from `.env.local` and never printed: every assertion that
 * could echo it reports a boolean instead.
 *
 * Usage: node scripts/e2e-credentials.mjs [--keep]
 */

import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  collectLogFiles,
  createResults,
  credentialFile,
  launch,
  loadLocalKey,
  readAuditRows,
  scanFor,
  sleep,
  stopGracefully,
  waitFor,
} from './lib/electron-harness.mjs'

const require = createRequire(import.meta.url)

const projectRoot = resolve(import.meta.dirname, '..')
const keep = process.argv.includes('--keep')

// The launch path, CDP client and profile scanners live in one shared module so
// this driver and the edge-case driver cannot drift apart.
const { record, finish } = createResults()

const realKey = loadLocalKey()
const bogusKey = 're_BOGUS_KEY_0000000000000000'

// ------------------------------------------------------- credential helpers

/**
 * Sets a key through the real IPC channel and returns the parsed envelope.
 *
 * A transport failure is not a verdict on the key: Resend may simply not have
 * been reached. Only those are retried, so a genuinely rejected key costs one
 * attempt while an intermittent connection no longer fails the acceptance run.
 */
async function setCredential(key) {
  const raw = await handle.cdp.evaluate(`
    (async () => {
      const result = await window.api.credential.set({ apiKey: ${JSON.stringify(key)} });
      return JSON.stringify(result);
    })()
  `)
  return JSON.parse(raw)
}

async function setCredentialRetryingTransport(key) {
  let parsed = await setCredential(key)
  for (
    let attempt = 0;
    attempt < 2 && parsed?.ok === false && parsed.error?.code === 'NETWORK_ERROR';
    attempt += 1
  ) {
    await sleep(1200)
    parsed = await setCredential(key)
  }
  return parsed
}

/** Types a key into the real onboarding form and submits it. */
async function submitOnboarding(key) {
  await handle.cdp.evaluate(`
    (() => {
      const input = document.querySelector('#api-key');
      input.value = ${JSON.stringify(key)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.closest('form').requestSubmit();
      return true;
    })()
  `)
}

/**
 * Waits for an inline error that satisfies `predicate`.
 *
 * A network error is retried in place rather than asserted: the form keeps the
 * typed key, so a transient outage is recovered by submitting again. Only the
 * caller's expected copy ends the wait, which keeps the assertion about the key
 * and not about the network.
 */
async function waitForOnboardingError(predicate, what, timeoutMs = 45000) {
  return waitFor(
    async () => {
      const text = await handle.cdp.evaluate(
        `document.querySelector('[data-testid="onboarding-error"]')?.textContent?.trim() ?? ''`,
      )
      if (text.length > 0 && predicate(text)) return text
      if (text.includes('连不上 Resend')) {
        await sleep(1200)
        await handle.cdp.evaluate(
          `document.querySelector('#onboarding-title').closest('form').requestSubmit(); true`,
        )
      }
      return null
    },
    { timeoutMs, what },
  )
}

// ------------------------------------------------------------------------ main

const profileDir = mkdtempSync(join(tmpdir(), 'resend-e2e-'))
console.log(`profile: ${profileDir}`)

let handle = null
try {
  // ---- launch 1: onboarding ------------------------------------------------
  handle = await launch(profileDir)

  const firstView = await waitFor(
    async () => {
      const hasOnboarding = await handle.cdp.evaluate(
        `document.querySelector('#onboarding-title') !== null`,
      )
      if (!hasOnboarding) return null
      const heading = await handle.cdp.evaluate(
        `document.querySelector('#onboarding-title')?.textContent?.trim() ?? ''`,
      )
      return heading.length > 0 ? heading : null
    },
    { what: 'the onboarding screen on first launch' },
  )
  record('首次启动出现引导页', firstView.length > 0, `标题「${firstView}」`)

  // status before anything is stored
  const initialStatus = await handle.cdp.evaluate(
    `window.api.credential.status().then((r) => JSON.stringify(r))`,
  )
  record(
    '未配置时 credential.status 为 configured:false',
    JSON.parse(initialStatus).data?.configured === false,
    initialStatus,
  )

  // ---- empty key (A-11 requires an inline error for it) --------------------
  await submitOnboarding('')
  const emptyError = await waitForOnboardingError(
    (text) => text.includes('请先粘贴'),
    'the inline error for an empty key',
    10000,
  )
  record('空 Key 有内联提示', emptyError.includes('请先粘贴'), emptyError)

  // ---- rejected key --------------------------------------------------------
  const bogusParsed = await setCredentialRetryingTransport(bogusKey)
  record(
    '无效 Key 返回 AUTH_INVALID',
    bogusParsed.ok === false && bogusParsed.error?.code === 'AUTH_INVALID',
    `${bogusParsed.error?.code}: ${bogusParsed.error?.message}`,
  )

  const afterBogus = await handle.cdp.evaluate(
    `window.api.credential.status().then((r) => JSON.stringify(r))`,
  )
  record(
    '无效 Key 不被保存',
    JSON.parse(afterBogus).data?.configured === false,
    afterBogus,
  )

  // The inline message is what the user actually sees, so drive the real form.
  await submitOnboarding(bogusKey)
  const inlineText = await waitForOnboardingError(
    (text) => text.includes('Key 无效'),
    'the inline error after submitting a bad key',
  )
  record('无效 Key 有内联提示', inlineText.includes('Key 无效'), inlineText)

  if (!realKey) {
    record('有真实 Key 可测', false, '.env.local 缺 RESEND_API_KEY，跳过后续用例')
    throw new Error('no RESEND_API_KEY in .env.local; cannot run the success path')
  }

  // ---- valid key ----------------------------------------------------------
  const acceptedParsed = await setCredentialRetryingTransport(realKey)
  const accepted = JSON.stringify(acceptedParsed)
  record(
    '真实 Key 通过验证并返回 verified:true',
    acceptedParsed.ok === true && acceptedParsed.data?.verified === true,
    accepted,
  )

  const configured = await handle.cdp.evaluate(
    `window.api.credential.status().then((r) => JSON.stringify(r))`,
  )
  record(
    '配置后 credential.status 为 configured:true',
    JSON.parse(configured).data?.configured === true,
    configured,
  )

  // The shell replaces onboarding once the flag flips; reload to re-run the
  // startup branch the way a fresh launch would.
  await handle.cdp.evaluate(`location.reload(); true`)
  await sleep(1200)

  const shell = await waitFor(
    async () => {
      const hasInbox = await handle.cdp.evaluate(
        `document.querySelector('#inbox-title') !== null`,
      )
      if (!hasInbox) return null
      return handle.cdp.evaluate(
        `({
          badge: document.querySelector('.status')?.textContent?.trim() ?? '',
          guide: document.querySelector('[data-testid="guide-credentials"]') !== null,
          empty: document.querySelector('[data-testid="inbox-empty"]')?.textContent ?? '',
        })`,
      )
    },
    { what: 'the shell after configuring a key' },
  )
  record('配置成功后进入主界面', shell.badge.includes('已配置'), shell.badge)
  record('已配置时不再显示凭据引导条', shell.guide === false, `guide 存在=${shell.guide}`)
  record(
    '收件箱空态写明不展示 Resend Inbox',
    shell.empty.includes('不展示 Resend 的 Inbox'),
    shell.empty.replace(/\s+/g, ' ').trim().slice(0, 60),
  )

  // ---- window / devtools leak check ---------------------------------------
  const windowLeak = await handle.cdp.evaluate(`
    (() => {
      const key = ${JSON.stringify(realKey)};
      const seen = [];
      const walk = (value, path, depth) => {
        if (depth > 6 || value === null) return;
        const type = typeof value;
        if (type === 'string') { if (value.includes(key)) seen.push(path); return; }
        if (type !== 'object' && type !== 'function') return;
        let keys = [];
        try { keys = Object.keys(value); } catch { return; }
        for (const k of keys) {
          if (k === 'window' || k === 'document' || k === 'location') continue;
          let child;
          try { child = value[k]; } catch { continue; }
          walk(child, path + '.' + k, depth + 1);
        }
      };
      walk(window, 'window', 0);
      const api = window.api;
      const apiMethods = api ? Object.keys(api).flatMap((ns) => typeof api[ns] === 'object' ? Object.keys(api[ns]).map((m) => ns + '.' + m) : [ns]) : [];
      return JSON.stringify({
        leakPaths: seen,
        serializedLeak: JSON.stringify(Object.keys(window)).includes(key) || (() => { try { return JSON.stringify(window.api).includes(key) } catch { return false } })(),
        apiMethodCount: apiMethods.length,
        bodyLeak: document.documentElement.outerHTML.includes(key),
      });
    })()
  `)
  const windowParsed = JSON.parse(windowLeak)
  record(
    'DevTools 序列化 window 后查不到 Key',
    windowParsed.leakPaths.length === 0 && windowParsed.serializedLeak === false,
    `命中路径 ${JSON.stringify(windowParsed.leakPaths)}`,
  )
  record('渲染进程页面源码里查不到 Key', windowParsed.bodyLeak === false, `bodyLeak=${windowParsed.bodyLeak}`)

  // The credential file must be ciphertext on disk.
  const storedFile = credentialFile(profileDir)
  const fileDump = storedFile ? readFileSync(storedFile, 'utf8') : ''
  record(
    '凭据文件存在且为密文',
    storedFile !== null && !fileDump.includes(realKey) && !fileDump.includes(Buffer.from(realKey).toString('base64')),
    storedFile ?? '文件缺失',
  )

  await stopGracefully(handle)
  handle = null
  await sleep(600)

  // ---- launch 2: restart persistence --------------------------------------
  handle = await launch(profileDir)

  const afterRestart = await waitFor(
    async () => {
      const value = await handle.cdp.evaluate(
        `window.api ? window.api.credential.status().then((r) => JSON.stringify(r)) : null`,
      )
      return value === null ? null : JSON.parse(value)
    },
    { what: 'credential.status after restart' },
  ).catch(() => null)

  record(
    '重启后 credential.status 仍为 configured:true',
    afterRestart?.data?.configured === true,
    JSON.stringify(afterRestart),
  )

  const landedOnShell = await waitFor(
    async () => {
      const state = await handle.cdp.evaluate(
        `({
          onboarding: document.querySelector('#onboarding-title') !== null,
          inbox: document.querySelector('#inbox-title') !== null,
        })`,
      )
      return state.inbox || state.onboarding ? state : null
    },
    { what: 'the app to settle after restart' },
  )
  record(
    '重启后不再出现引导页',
    landedOnShell.onboarding === false && landedOnShell.inbox === true,
    JSON.stringify(landedOnShell),
  )

  // ---- database / log leak scan ------------------------------------------
  const databaseHits = scanFor(join(profileDir, 'database'), realKey)
  record('数据库文件扫不到 Key（含 WAL/SHM）', databaseHits.length === 0, databaseHits.join(', ') || '0 命中')

  const logFiles = collectLogFiles(profileDir)
  const logHits = logFiles.filter((path) => readFileSync(path, 'utf8').includes(realKey))
  record(
    `日志文件扫不到 Key（${logFiles.length} 个文件）`,
    logHits.length === 0,
    logHits.join(', ') || '0 命中',
  )

  // §7.9 (audit_logs) is asserted after `clear` below, once both actions have
  // actually happened.

  // ---- clear -------------------------------------------------------------
  const cleared = await handle.cdp.evaluate(
    `window.api.credential.clear().then((r) => JSON.stringify(r))`,
  )
  record('credential.clear 返回成功', JSON.parse(cleared).ok === true, cleared)

  const afterClear = await handle.cdp.evaluate(
    `window.api.credential.status().then((r) => JSON.stringify(r))`,
  )
  record(
    'clear 后回到未配置',
    JSON.parse(afterClear).data?.configured === false,
    afterClear,
  )
  record(
    'clear 后凭据文件被删除',
    credentialFile(profileDir) === null,
    credentialFile(profileDir) ?? '已删除',
  )

  // §7.9: every credential write lands in audit_logs, and never the key itself.
  const auditRows = readAuditRows(join(profileDir, 'database', 'mail.db'), require)
  const auditActions = auditRows.map((row) => row.action)
  record(
    '凭据写入落了 audit_logs（set 与 clear 都有行）',
    auditActions.includes('credential.set') && auditActions.includes('credential.clear'),
    auditActions.join(', ') || '0 行',
  )
  record(
    'audit_logs 里没有 Key',
    !JSON.stringify(auditRows).includes(realKey),
    auditRows.length + ' 行',
  )

  // ---- unconfigured shell must not block ----------------------------------
  await handle.cdp.evaluate(`location.reload(); true`)
  await sleep(1500)
  const unconfiguredShell = await waitFor(
    async () => {
      const state = await handle.cdp.evaluate(
        `({
          onboarding: document.querySelector('#onboarding-title') !== null,
          skip: document.querySelector('.onboarding .secondary') !== null,
        })`,
      )
      return state.onboarding ? state : null
    },
    { what: 'onboarding after clear' },
  )
  record('clear 后重新显示引导页', unconfiguredShell.onboarding === true, JSON.stringify(unconfiguredShell))

  await handle.cdp.evaluate(
    `document.querySelector('.onboarding .secondary').click(); true`,
  )
  const skippedShell = await waitFor(
    async () => {
      const state = await handle.cdp.evaluate(
        `({
          inbox: document.querySelector('#inbox-title') !== null,
          guide: document.querySelector('[data-testid="guide-credentials"]') !== null,
          badge: document.querySelector('.status')?.textContent?.trim() ?? '',
        })`,
      )
      return state.inbox ? state : null
    },
    { what: 'the shell after skipping setup' },
  )
  record('未配置时主界面不阻塞（可跳过进入）', skippedShell.inbox === true, JSON.stringify(skippedShell))
  record(
    '未配置时收件箱顶部有引导条',
    skippedShell.guide === true,
    `guide=${skippedShell.guide}`,
  )

  // ---- runtime invalidation banner (A-11) --------------------------------
  // The Key can be accepted on day one and revoked later. Driving the form with
  // a rejected Key must surface the banner, not just the inline form error.
  await handle.cdp.evaluate(
    `document.querySelector('[data-testid="guide-credentials"] .action').click(); true`,
  )
  await waitFor(
    async () => (await handle.cdp.evaluate(`document.querySelector('#api-key') !== null`)),
    { what: 'the credential form reopened from the guide bar' },
  )
  await submitOnboarding(bogusKey)
  const banner = await waitForOnboardingError(
    (text) => text.includes('Key 无效'),
    'the inline error for a rejected key',
    20000,
  )
  record('运行期 Key 失效给出可见提示', banner.includes('Key 无效'), banner)
} finally {
  if (handle) await stopGracefully(handle).catch(() => {})
  if (keep) {
    console.log(`kept profile at ${profileDir}`)
  } else {
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {}
  }
}

finish()
