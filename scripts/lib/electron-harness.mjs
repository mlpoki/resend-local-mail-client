/**
 * Shared Electron + CDP harness for the ticket-04 acceptance scripts.
 *
 * Both the happy-path driver (`e2e-credentials.mjs`) and the edge-case driver
 * (`e2e-credentials-edge.mjs`) need the same three things: a runnable Electron
 * binary, a way to launch the built app on a throwaway profile, and a small CDP
 * client to drive the real renderer. Keeping one copy means a fix to the launch
 * path cannot silently diverge between the two.
 */

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const projectRoot = resolve(import.meta.dirname, '..', '..')

// --------------------------------------------------------------------- output

export function createResults() {
  const results = []
  return {
    results,
    record(name, passed, detail) {
      results.push({ name, passed, detail })
      console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
    },
    /** Prints the summary and sets a non-zero exit code when anything failed. */
    finish() {
      const failed = results.filter((entry) => !entry.passed)
      console.log(`\n${results.length - failed.length}/${results.length} passed`)
      for (const entry of failed) console.log(`  FAILED: ${entry.name} — ${entry.detail ?? ''}`)
      if (failed.length > 0) process.exitCode = 1
      return failed.length === 0
    },
  }
}

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

// -------------------------------------------------------------------- secrets

/** Reads `RESEND_API_KEY` from `.env.local`; never logs the value. */
export function loadLocalKey() {
  const path = join(projectRoot, '.env.local')
  if (!existsSync(path)) return null
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*RESEND_API_KEY\s*=\s*(.*?)\s*$/.exec(line)
    if (match?.[1]) return match[1].replace(/^(['"])(.*)\1$/, '$2')
  }
  return null
}

// -------------------------------------------------------------------- waitFor

export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 150, what = 'condition' } = {}) {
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

export async function fetchJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  return response.json()
}

// ---------------------------------------------------------------- CDP client

/** Minimal CDP client over the DevTools websocket, using only Node built-ins. */
export class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    /** Console entries captured after `enableConsole`; used by the CSP check. */
    this.consoleMessages = []
    /** Populated by `enableLog`; page-level errors and CSP violations. */
    this.logEntries = []
    this.socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed before the response arrived'))
      }
      this.pending.clear()
    })
    this.socket.addEventListener('message', (event) => {
      const payload = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString())
      if (payload.id === undefined) {
        if (payload.method === 'Log.entryAdded') this.logEntries.push(payload.params.entry)
        if (payload.method === 'Runtime.consoleAPICalled') {
          this.consoleMessages.push({
            type: payload.params.type,
            text: (payload.params.args ?? [])
              .map((arg) => arg.value ?? arg.description ?? '')
              .join(' '),
          })
        }
        return
      }
      const waiter = this.pending.get(payload.id)
      if (!waiter) return
      this.pending.delete(payload.id)
      if (payload.error) waiter.reject(new Error(payload.error.message))
      else waiter.resolve(payload.result)
    })
  }

  send(method, params = {}) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('DevTools socket is not open'))
    }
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

  /** Starts capturing console + log events, including CSP violations. */
  async enableDiagnostics() {
    await this.send('Runtime.enable')
    await this.send('Log.enable')
  }

  close() {
    try {
      this.socket.close()
    } catch {}
  }
}

// ------------------------------------------------------------- binary probing

/** Deterministic, cached choice of binary; decided by an actual app launch. */
let electronBinary = null

function candidateBinaries() {
  if (process.env['ELECTRON_EXEC_PATH']) return [process.env['ELECTRON_EXEC_PATH']]
  // Electron prepares its binary on first use after a fresh install.
  const bundled = createRequire(import.meta.url)('electron')
  const staging = join(tmpdir(), 'resend-e2e-electron')
  const copy = join(staging, 'electron.exe')
  if (!existsSync(copy)) {
    cpSync(dirname(bundled), staging, { recursive: true })
  }
  return [bundled, copy]
}

/**
 * Picks an Electron binary that can actually run the app.
 *
 * An Electron binary living *inside* the workspace directory reports
 * `--version` fine but exits immediately (code `0xc0000003`) as soon as it loads
 * the app — recorded in issue 02 and still true on 2026-11-07 — while an
 * identical copy outside the workspace runs normally. So the check is a real
 * launch, not `--version`. `ELECTRON_EXEC_PATH` overrides the whole probe.
 */
export async function resolveElectronBinary() {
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

/** Allocates an ephemeral free TCP port on 127.0.0.1 to avoid collisions with existing listeners. */
async function allocateFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

/** Launches the app on a throwaway profile and waits for the CDP target. */
async function smokeLaunch(binary) {
  const profile = mkdtempSync(join(tmpdir(), 'resend-smoke-'))
  const port = await allocateFreePort()
  const env = appEnvironment()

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
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      // Windows can still hold the profile for a moment after the parent exits
      // (GPU/renderer teardown). That is not a launch failure: the only thing
      // this probe decides is whether the binary can start the app. Leaving a
      // temp directory is harmless; turning that into "no usable binary"
      // silently aborts the whole acceptance run.
    }
  }
}

/**
 * The environment a real launch needs.
 *
 * Electron treats the mere presence of `ELECTRON_RUN_AS_NODE` as "be a Node
 * host", even when it is empty, so it has to be dropped rather than blanked.
 */
export function appEnvironment() {
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: '1' }
  delete env['ELECTRON_RUN_AS_NODE']
  return env
}

// ------------------------------------------------------------ app lifecycle

/** Launches the built app on its own profile and returns a handle. */
export async function launch(profileDir) {
  const binary = await resolveElectronBinary()
  const port = await allocateFreePort()

  // `--user-data-dir` is Electron's own switch, so the run gets a throwaway
  // profile without any test-only seam in the app's source.
  const child = spawn(
    binary,
    ['.', `--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`],
    { cwd: projectRoot, env: appEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] },
  )

  const logs = []
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()))

  const target = await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `app exited with code ${child.exitCode}: ${logs.join('').trim().slice(0, 400)}`,
        )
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
 * A hard kill is the wrong instrument for the *restart* check. Chromium
 * persists its `os_crypt` master key to `Local State` during a graceful
 * shutdown (measured 2026-11-07; `SIGKILL` loses it and every stored blob
 * becomes undecryptable until the key is regenerated).
 */
export async function stopGracefully(handle) {
  const exited = new Promise((done) => {
    handle.child.once('exit', done)
    setTimeout(done, 15000)
  })
  try {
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

/** Kills the app without letting it shut down, simulating a crash. */
export async function stopHard(handle) {
  const exited = new Promise((done) => {
    handle.child.once('exit', done)
    setTimeout(done, 10000)
  })
  handle.cdp.close()
  handle.child.kill('SIGKILL')
  await exited
}

// --------------------------------------------------------- profile artefacts

/** The credential file the app writes, if it exists. */
export function credentialFile(profileDir) {
  const candidate = join(profileDir, 'credentials', 'api-key.json')
  return existsSync(candidate) ? candidate : null
}

export function collectLogFiles(profileDir) {
  const directory = join(profileDir, 'logs')
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((path) => path.endsWith('.log'))
}

/** Recursively finds every file under `dir` whose bytes contain `needle`. */
export function scanFor(dir, needle) {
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

/** Reads `audit_logs` rows from the archive, read-only. */
export function readAuditRows(databasePath, requireFromScript) {
  if (!existsSync(databasePath)) return []
  // better-sqlite3 is a runtime dependency of the app under test, so the caller
  // passes in its own `require` rather than this helper guessing at one.
  const database = requireFromScript('better-sqlite3')(databasePath, { readonly: true })
  try {
    return database
      .prepare('SELECT action, actor, result FROM audit_logs ORDER BY created_at')
      .all()
      .map((row) => ({ action: String(row.action), actor: String(row.actor), result: String(row.result) }))
  } finally {
    database.close()
  }
}
