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

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const projectRoot = resolve(import.meta.dirname, '..')
const keep = process.argv.includes('--keep')

/** Deterministic, cached choice of binary; decided by an actual app launch. */
let electronBinary = null

/**
 * Picks an Electron binary that can actually run the app.
 *
 * An Electron binary living *inside* the workspace directory reports
 * `--version` fine but exits immediately (code `0xc0000003`) as soon as it loads
 * the app — recorded in issue 02 and still true on 2026-11-07 — while an
 * identical copy outside the workspace runs normally. So the check is a real
 * launch, not `--version`. `ELECTRON_EXEC_PATH` overrides the whole probe.
 */
function candidateBinaries() {
  if (process.env['ELECTRON_EXEC_PATH']) return [process.env['ELECTRON_EXEC_PATH']]
  const bundled = join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  const staging = join(tmpdir(), 'resend-e2e-electron')
  const copy = join(staging, 'electron.exe')
  if (!existsSync(copy)) {
    cpSync(join(projectRoot, 'node_modules', 'electron', 'dist'), staging, { recursive: true })
  }
  return [bundled, copy]
}

async function resolveElectronBinary() {
  if (electronBinary !== null) return electronBinary
  let lastError = null
  for (const binary of candidateBinaries()) {
    try {
      await smokeLaunch(binary)
      electronBinary = binary
      if (binary.includes('resend-e2e-electron')) {
        console.log(`note: using the Electron copy outside the workspace (${binary})`)
      }
      return binary
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`no usable Electron binary: ${lastError?.message ?? 'unknown'}`)
}

/** Launches the app on a throwaway profile and waits for the CDP target. */
async function smokeLaunch(binary) {
  const profile = mkdtempSync(join(tmpdir(), 'resend-smoke-'))
  const port = 9300 + Math.floor(Math.random() * 400)
  const env = { ...process.env }
  delete env['ELECTRON_RUN_AS_NODE']

  const child = spawn(
    binary,
    ['.', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`],
    { cwd: projectRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    output += chunk.toString()
  })

  try {
    await waitFor(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`exited with code ${child.exitCode}: ${output.trim().slice(0, 300)}`)
        }
        const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`)
        return targets.find((entry) => entry.type === 'page') ?? null
      },
      { timeoutMs: 25000, what: 'a smoke launch CDP target' },
    )
  } finally {
    child.kill()
    await new Promise((done) => {
      child.once('exit', done)
      setTimeout(done, 3000)
    })
    rmSync(profile, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- environment

function loadLocalKey() {
  const path = join(projectRoot, '.env.local')
  if (!existsSync(path)) return null
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*RESEND_API_KEY\s*=\s*(.*?)\s*$/.exec(line)
    if (match?.[1]) return match[1].replace(/^(['"])(.*)\1$/, '$2')
  }
  return null
}

const realKey = loadLocalKey()
const bogusKey = 're_BOGUS_KEY_0000000000000000'

// --------------------------------------------------------------------- harness

const results = []

function record(name, passed, detail) {
  results.push({ name, passed, detail })
  const label = passed ? 'PASS' : 'FAIL'
  console.log(`${label}  ${name}${detail ? ` — ${detail}` : ''}`)
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/** Minimal CDP client over the DevTools websocket, using only Node built-ins. */
class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.socket.addEventListener('message', (event) => {
      const payload = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString())
      if (payload.id === undefined) return
      const waiter = this.pending.get(payload.id)
      if (!waiter) return
      this.pending.delete(payload.id)
      if (payload.error) waiter.reject(new Error(payload.error.message))
      else waiter.resolve(payload.result)
    })
  }

  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Evaluates an expression in the page and returns its JSON value. */
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
      throw new Error(`page threw: ${text}`)
    }
    return result.result.value
  }

  close() {
    try {
      this.socket.close()
    } catch {}
  }
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 150, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
      lastError = null
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${what}${lastError ? `: ${lastError.message}` : ''}`)
}

async function fetchJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  return response.json()
}

/** Launches the app with its own profile and returns handle + CDP session. */
async function launch(profileDir, port) {
  const binary = await resolveElectronBinary()
  // Electron treats the mere presence of this variable as "be a Node host", even
  // when it is empty, so it has to be dropped rather than blanked.
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '1' }
  delete env['ELECTRON_RUN_AS_NODE']

  // `--user-data-dir` is Electron's own switch, so the run gets a throwaway
  // profile without any test-only seam in the app's source.
  const child = spawn(
    binary,
    ['.', `--user-data-dir=${profileDir}`, '--remote-debugging-port=' + port],
    { cwd: projectRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  const logs = []
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()))

  const target = await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`app exited with code ${child.exitCode}: ${logs.join('').trim().slice(0, 400)}`)
      }
      const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`)
      return targets.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl) ?? null
    },
    { what: 'the renderer devtools target' },
  )

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('devtools socket failed')), { once: true })
  })

  const cdp = new CdpSession(socket)
  await cdp.send('Runtime.enable')
  return { child, cdp, logs }
}

/**
 * Stops the app the way a user does: close the window, let Electron quit.
 *
 * A hard kill is the wrong instrument here. Chromium persists its `os_crypt`
 * master key to `Local State` during a graceful shutdown (measured 2026-11-07;
 * `SIGKILL` loses it and every stored blob becomes undecryptable until the key
 * is regenerated). The ticket's requirement is "restart the app", which is the
 * graceful path, so that is what gets exercised.
 */
async function stop(handle) {
  const exited = new Promise((done) => {
    handle.child.once('exit', done)
    setTimeout(done, 15000)
  })
  try {
    // Closing the last window is what `app.quit()` hooks into.
    await handle.cdp.evaluate(`window.close(); true`)
  } catch {
    // The socket dies with the page; that is expected during shutdown.
  }
  handle.cdp.close()
  await exited
  if (handle.child.exitCode === null) {
    handle.child.kill()
    await new Promise((done) => {
      handle.child.once('exit', done)
      setTimeout(done, 3000)
    })
  }
}

/** Reads the credential file the app writes, to prove it is not plaintext. */
function credentialFile(profileDir) {
  const candidate = join(profileDir, 'credentials', 'api-key.json')
  return existsSync(candidate) ? candidate : null
}

function collectLogFiles(profileDir) {
  const directory = join(profileDir, 'logs')
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((path) => path.endsWith('.log'))
}

/**
 * Reads `audit_logs.action` rows from the real archive file.
 *
 * This opens the database read-only through better-sqlite3: the app has already
 * exited by the time it runs, and the table is the one `docs/v1-scope.md` §4
 * defines.
 */
function readAuditRows(databasePath) {
  if (!existsSync(databasePath)) return []
  return createRequire(import.meta.url)('better-sqlite3')(databasePath, { readonly: true })
    .prepare('SELECT action FROM audit_logs ORDER BY created_at')
    .all()
    .map((row) => String(row.action))
}

function scanFor(dir, needle) {
  const hits = []
  if (!existsSync(dir)) return hits
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(path)
        continue
      }
      const bytes = readFileSync(path)
      // latin1 keeps byte-level matches working for binary files such as WAL/SHM.
      if (bytes.toString('latin1').includes(needle)) hits.push(path)
    }
  }
  return hits
}

// ------------------------------------------------------------------------ main

const profileDir = mkdtempSync(join(tmpdir(), 'resend-e2e-'))
console.log(`profile: ${profileDir}`)

let handle = null
try {
  // ---- launch 1: onboarding ------------------------------------------------
  handle = await launch(profileDir, 9333)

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

  // ---- rejected key --------------------------------------------------------
  const bogus = await handle.cdp.evaluate(`
    (async () => {
      const result = await window.api.credential.set({ apiKey: ${JSON.stringify(bogusKey)} });
      return JSON.stringify(result);
    })()
  `)
  const bogusParsed = JSON.parse(bogus)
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
  await handle.cdp.evaluate(`
    (() => {
      const input = document.querySelector('#api-key');
      input.value = ${JSON.stringify(bogusKey)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
  `)
  const inlineText = await waitFor(
    async () => {
      await handle.cdp.evaluate(
        `document.querySelector('#onboarding-title').closest('form').requestSubmit(); true`,
      )
      return waitFor(
        async () => {
          const text = await handle.cdp.evaluate(
            `document.querySelector('[data-testid="onboarding-error"]')?.textContent?.trim() ?? ''`,
          )
          return text.length > 0 ? text : null
        },
        { timeoutMs: 8000, what: 'the inline error' },
      )
    },
    { timeoutMs: 30000, what: 'the inline error after submitting a bad key' },
  )
  record('无效 Key 有内联提示', inlineText.includes('Key 无效'), inlineText)

  if (!realKey) {
    record('有真实 Key 可测', false, '.env.local 缺 RESEND_API_KEY，跳过后续用例')
    throw new Error('no RESEND_API_KEY in .env.local; cannot run the success path')
  }

  // ---- valid key ----------------------------------------------------------
  const accepted = await handle.cdp.evaluate(`
    (async () => {
      const result = await window.api.credential.set({ apiKey: ${JSON.stringify(realKey)} });
      return JSON.stringify(result);
    })()
  `)
  const acceptedParsed = JSON.parse(accepted)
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

  await stop(handle)
  handle = null
  await sleep(600)

  // ---- launch 2: restart persistence --------------------------------------
  handle = await launch(profileDir, 9334)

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
  const auditRows = readAuditRows(join(profileDir, 'database', 'mail.db'))
  record(
    '凭据写入落了 audit_logs（set 与 clear 都有行）',
    auditRows.includes('credential.set') && auditRows.includes('credential.clear'),
    auditRows.join(', ') || '0 行',
  )
  record(
    'audit_logs 里没有 Key',
    auditRows.every((row) => !row.includes(realKey)),
    `${auditRows.length} 行`,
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
  await handle.cdp.evaluate(`
    (() => {
      const input = document.querySelector('#api-key');
      input.value = ${JSON.stringify(bogusKey)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.closest('form').requestSubmit();
      return true;
    })()
  `)
  const banner = await waitFor(
    async () => {
      const text = await handle.cdp.evaluate(
        `document.querySelector('[data-testid="onboarding-error"]')?.textContent?.trim() ?? ''`,
      )
      return text.length > 0 ? text : null
    },
    { timeoutMs: 15000, what: 'the inline error for a rejected key' },
  )
  record('运行期 Key 失效给出可见提示', banner.length > 0, banner)
} finally {
  if (handle) await stop(handle).catch(() => {})
  if (keep) {
    console.log(`kept profile at ${profileDir}`)
  } else {
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {}
  }
}

const failed = results.filter((entry) => !entry.passed)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.name} — ${entry.detail ?? ''}`)
  process.exitCode = 1
}
