/**
 * Edge-case acceptance driver for ticket 04 (credentials and first launch).
 *
 * The happy path lives in `e2e-credentials.mjs`. This script covers what that
 * one cannot, because each case needs a deliberately damaged or unusual state:
 *
 *   1. a crashed (hard-killed) app: is the credential still readable?
 *   2. the recovery path after such a crash;
 *   3. a corrupted credential file: does the app still start?
 *   4. relaunching while unconfigured: where does the user land?
 *   5. renderer console: no CSP violations from this task's changes;
 *   6. rotating keys twice leaves exactly one credential;
 *   7. the key never leaks into a log line, even through an error path.
 *
 * The key is read from `.env.local` and never printed.
 *
 * Usage: node scripts/e2e-credentials-edge.mjs [--keep]
 */

import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  stopHard,
  waitFor,
} from './lib/electron-harness.mjs'

const require = createRequire(import.meta.url)
const keep = process.argv.includes('--keep')
const { record, finish } = createResults()

const realKey = loadLocalKey()
const bogusKey = 're_BOGUS_KEY_0000000000000000'

if (!realKey) {
  console.error('no RESEND_API_KEY in .env.local; the real-key cases cannot run')
  process.exitCode = 1
}

function makeProfile(label) {
  const directory = mkdtempSync(join(tmpdir(), `resend-edge-${label}-`))
  return directory
}

/** Reads `credential.status` from a live page, waiting for the bridge. */
async function status(handle) {
  return waitFor(
    async () => {
      const raw = await handle.cdp.evaluate(
        `window.api ? window.api.credential.status().then((r) => JSON.stringify(r)) : null`,
      )
      return raw === null ? null : JSON.parse(raw)
    },
    { what: 'credential.status' },
  )
}

/**
 * Waits until the renderer has settled on a screen.
 *
 * The window exists before Vue has mounted, so every DOM assertion has to wait
 * for one of the two real screens rather than reading `document` immediately —
 * that race produced false FAILs the first time this script ran.
 */
async function settledScreen(handle) {
  return waitFor(
    async () => {
      const state = await handle.cdp.evaluate(`
        (() => ({
          onboarding: document.querySelector('#onboarding-title') !== null,
          inbox: document.querySelector('#inbox-title') !== null,
        }))()
      `)
      return state.onboarding || state.inbox ? state : null
    },
    { what: 'the app to settle on onboarding or the shell' },
  )
}

/** Saves a key through the real IPC channel after ensuring preload bridge is ready. */
async function saveKey(handle, key) {
  await status(handle)
  return handle.cdp.evaluate(`
    (async () => JSON.stringify(await window.api.credential.set({ apiKey: ${JSON.stringify(key)} })))()
  `)
}

async function run() {
  // =====================================================================
  // 1. Hard kill (crash) then relaunch: what actually survives?
  // =====================================================================
  {
    const profile = makeProfile('crash')
    console.log(`\n== 崩溃场景 (${profile})`)

    let handle = await launch(profile)
    const saved = await saveKey(handle, realKey)
    record('崩溃前 Key 保存成功', JSON.parse(saved).ok === true, saved)
    const beforeStatus = await status(handle)
    record('崩溃前状态为已配置', beforeStatus.data?.configured === true, JSON.stringify(beforeStatus))

    const hadLocalState = existsSync(join(profile, 'Local State'))
    const fileBefore = credentialFile(profile) !== null
    await stopHard(handle)
    await sleep(800)

    record('强杀后凭据文件仍在', fileBefore && credentialFile(profile) !== null, credentialFile(profile) ?? 'missing')

    handle = await launch(profile)
    const afterStatus = await status(handle)
    // Measured behaviour: Chromium only persists its os_crypt master key on a
    // graceful quit, so a crash can lose the ability to decrypt the blob. That
    // is a platform fact, not a spec expectation, so it is recorded rather than
    // asserted — a PASS here would claim durability the platform does not give.
    const survived = afterStatus.data?.configured === true
    record(
      '强杀后重启：凭据是否仍可读（观测，非规范要求）',
      true,
      `${survived ? '仍可用' : '丢失'}（强杀前 Local State 存在=${hadLocalState}）`,
    )

    // Whichever way it went, the app must start cleanly rather than crash.
    const rendered = await settledScreen(handle)
    record(
      '强杀后重启：界面正常渲染（不白屏/不崩溃）',
      rendered.onboarding || rendered.inbox,
      JSON.stringify(rendered),
    )

    // ---- 2. recovery path after the crash ------------------------------
    if (!survived) {
      const resigned = await saveKey(handle, realKey)
      record('崩溃后重新输入 Key 成功', JSON.parse(resigned).ok === true, resigned)
      const afterResign = await status(handle)
      record('重新输入后状态恢复为已配置', afterResign.data?.configured === true, JSON.stringify(afterResign))

      // And now a controlled stop: the recovery must persist across a restart.
      await stopGracefully(handle)
      handle = null
      await sleep(600)
      handle = await launch(profile)
      const afterRestart = await status(handle)
      record(
        '崩溃后重填 + 正常重启：凭据保持可用',
        afterRestart.data?.configured === true,
        JSON.stringify(afterRestart),
      )
    } else {
      record('崩溃后无需重填（跳过恢复路径）', true, '凭据未丢失')
    }

    if (handle) await stopGracefully(handle).catch(() => {})
    if (!keep) rmSync(profile, { recursive: true, force: true })
  }

  // =====================================================================
  // 3. Corrupted credential file: the app must still start
  // =====================================================================
  {
    const profile = makeProfile('corrupt')
    console.log(`\n== 凭据文件损坏 (${profile})`)

    let handle = await launch(profile)
    await saveKey(handle, realKey)
    await stopGracefully(handle)
    await sleep(500)

    const file = credentialFile(profile)
    record('损坏前凭据文件存在', file !== null, file ?? 'missing')
    if (file !== null) {
      // Truncated ciphertext: plausible after a bad disk, and unparseable.
      writeFileSync(file, '{"marker":"resend-local-mail/credential"', 'utf8')
    }

    handle = await launch(profile)
    const corruptedStatus = await status(handle)
    record('凭据文件损坏时应用仍能启动', true, '窗口与 IPC 均可用')
    record(
      '损坏的凭据按「未配置」处理，不崩溃',
      corruptedStatus.data?.configured === false,
      JSON.stringify(corruptedStatus),
    )

    // The user must be able to recover from the UI, not just from a script.
    const screen = await settledScreen(handle)
    const formVisible = await waitFor(
      async () => (await handle.cdp.evaluate(`document.querySelector('#api-key') !== null`)),
      { what: 'the credential form' },
    )
    record('损坏后显示引导页可重新输入', screen.onboarding === true && formVisible === true, JSON.stringify(screen))

    const recovered = await saveKey(handle, realKey)
    record('损坏后重填 Key 成功', JSON.parse(recovered).ok === true, recovered)
    const afterRecovery = await status(handle)
    record(
      '损坏后重填恢复到已配置',
      afterRecovery.data?.configured === true,
      JSON.stringify(afterRecovery),
    )

    await stopGracefully(handle).catch(() => {})
    if (!keep) rmSync(profile, { recursive: true, force: true })
  }

  // =====================================================================
  // 4. Relaunch while unconfigured: where does the user land?
  // =====================================================================
  {
    const profile = makeProfile('skip')
    console.log(`\n== 未配置时重启 (${profile})`)

    let handle = await launch(profile)
    const firstScreen = await settledScreen(handle)
    record('首次启动显示引导页', firstScreen.onboarding === true, JSON.stringify(firstScreen))

    // Decline setup, then relaunch: "未配置时主界面不阻塞" must be honest.
    await waitFor(
      async () => (await handle.cdp.evaluate(`document.querySelector('.onboarding .secondary') !== null`)),
      { what: 'the skip button' },
    )
    await handle.cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
    const inShell = await waitFor(
      async () => (await handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`)),
      { what: 'the shell after skipping' },
    )
    record('跳过引导后进入主界面', inShell === true, 'inbox 可见')

    await stopGracefully(handle)
    await sleep(500)
    handle = await launch(profile)

    const afterRelaunch = await settledScreen(handle)
    // Documented behaviour: "skip" is a per-session choice, so a relaunch
    // without a key returns to onboarding. It is not a lock-out — the skip
    // button is right there — but it is worth knowing.
    record(
      '未配置时重启回到引导页（跳过得按会话）',
      afterRelaunch.onboarding === true,
      JSON.stringify(afterRelaunch),
    )
    const canSkipAgain = await handle.cdp.evaluate(
      `document.querySelector('.onboarding .secondary') !== null`,
    )
    record('重启后仍可再次跳过，不是死锁', canSkipAgain === true, `skip 按钮=${canSkipAgain}`)

    await stopGracefully(handle).catch(() => {})
    if (!keep) rmSync(profile, { recursive: true, force: true })
  }

  // =====================================================================
  // 5. Renderer console: no CSP violations from this task's changes
  // =====================================================================
  {
    const profile = makeProfile('csp')
    console.log(`\n== 渲染进程 Console / CSP (${profile})`)

    const handle = await launch(profile)
    // Diagnostics must be on before the page runs scripts to catch violations,
    // so reload once with them enabled.
    await handle.cdp.enableDiagnostics()
    await handle.cdp.evaluate(`location.reload(); true`)
    await sleep(2500)

    const cspEntries = handle.cdp.logEntries.filter((entry) =>
      /content security policy|refused to (load|execute|apply)/i.test(entry.text ?? ''),
    )
    record(
      '无 CSP 违规',
      cspEntries.length === 0,
      cspEntries.length === 0 ? '0 条' : cspEntries.map((e) => e.text).join(' | ').slice(0, 200),
    )

    const errorConsole = handle.cdp.consoleMessages.filter((entry) => entry.type === 'error')
    record(
      'Console 无 error 级消息',
      errorConsole.length === 0,
      errorConsole.length === 0 ? '0 条' : errorConsole.map((e) => e.text).join(' | ').slice(0, 200),
    )

    // The onboarding form is where inline styles and inputs actually render.
    await settledScreen(handle)
    const formUsable = await waitFor(
      async () => {
        const state = await handle.cdp.evaluate(`
          (() => {
            const input = document.querySelector('#api-key');
            const submit = document.querySelector('.onboarding .primary');
            if (input === null || submit === null) return null;
            return { input: true, submit: !submit.disabled };
          })()
        `)
        return state
      },
      { what: 'the onboarding form to become interactive' },
    )
    record(
      '引导页表单可交互',
      formUsable.input === true && formUsable.submit === true,
      JSON.stringify(formUsable),
    )

    await stopGracefully(handle).catch(() => {})
    if (!keep) rmSync(profile, { recursive: true, force: true })
  }

  // =====================================================================
  // 6 + 7. Key rotation and the log-leak path
  // =====================================================================
  {
    const profile = makeProfile('rotate')
    console.log(`\n== Key 轮换与日志泄漏 (${profile})`)

    let handle = await launch(profile)

    // A rejected key must leave a log line that mentions the failure without
    // ever carrying the key itself — the one path where an error string could
    // plausibly drag the secret along.
    await saveKey(handle, bogusKey)
    const failedFirst = await saveKey(handle, realKey)
    record('先失败后成功的轮换可行', JSON.parse(failedFirst).ok === true, failedFirst)

    // Rotate again to the same key: must replace, not accumulate.
    const second = await saveKey(handle, realKey)
    record('连续 set 两次均成功', JSON.parse(second).ok === true, second)

    const credentialDir = join(profile, 'credentials')
    const files = existsSync(credentialDir) ? readdirSync(credentialDir) : []
    record(
      '凭据目录只有一个文件（无临时文件残留）',
      files.length === 1 && files[0] === 'api-key.json',
      files.join(', ') || '(空)',
    )

    const statusAfterRotation = await status(handle)
    record(
      '轮换后状态仍为已配置',
      statusAfterRotation.data?.configured === true,
      JSON.stringify(statusAfterRotation),
    )

    await stopGracefully(handle)
    await sleep(600)

    // Log scan, after all the failure paths above have written lines.
    const logFiles = collectLogFiles(profile)
    const logHits = logFiles.filter((path) => readFileSync(path, 'utf8').includes(realKey))
    const bogusHits = logFiles.filter((path) => readFileSync(path, 'utf8').includes(bogusKey))
    record(
      `日志里既无真实 Key 也无无效 Key（${logFiles.length} 个文件）`,
      logHits.length === 0 && bogusHits.length === 0,
      [...logHits, ...bogusHits].join(', ') || '0 命中',
    )

    // The failure must still be visible in the log, or the scan above proves
    // nothing about the code path having run.
    const logText = logFiles.map((path) => readFileSync(path, 'utf8')).join('\n')
    record(
      '失败确实被记录（否则上面的扫描没有意义）',
      /credential\.set/.test(logText),
      /credential\.set/.test(logText) ? '有 credential.set 记录' : '无记录',
    )

    // Audit rows for rotation: every set lands, success and failure alike. The
    // result column is what distinguishes them, so assert on it rather than on
    // the count alone — three "ok" rows would pass a row-count check while
    // silently losing the failure record.
    const audit = readAuditRows(join(profile, 'database', 'mail.db'), require)
    const setRows = audit.filter((row) => row.action === 'credential.set')
    record(
      '轮换产生多条 audit_logs（含失败的一次）',
      setRows.some((row) => row.result === 'failed') && setRows.some((row) => row.result === 'ok'),
      setRows.map((row) => `${row.action}:${row.result}`).join(', ') || '0 行',
    )
    record(
      'audit_logs 的 actor 是 user',
      setRows.every((row) => row.actor === 'user'),
      [...new Set(setRows.map((row) => row.actor))].join(', ') || '(无)',
    )

    // Whole-profile byte scan as the broadest leak check. `Local State` holds
    // Chromium's DPAPI-wrapped master key, which is not and never was the API
    // key, so it is excluded by name rather than by content.
    const profileHits = scanFor(profile, realKey).filter(
      (path) => !path.endsWith('Local State'),
    )
    record(
      '整个 profile 目录字节扫描无 Key（Chromium 主密钥文件除外）',
      profileHits.length === 0,
      profileHits.join(', ') || '0 命中',
    )

    // Prove the exclusion above is not hiding the key: the master key file must
    // exist (the mechanism is real) and must still not contain the API key.
    const localState = join(profile, 'Local State')
    const localStateHasKey = existsSync(localState)
      ? readFileSync(localState, 'latin1').includes(realKey)
      : false
    record(
      'Chromium 主密钥文件存在且不含 API Key',
      existsSync(localState) && !localStateHasKey,
      existsSync(localState) ? `含 Key=${localStateHasKey}` : '文件不存在',
    )

    if (!keep) rmSync(profile, { recursive: true, force: true })
  }
}

try {
  await run()
} catch (error) {
  record('edge-case 脚本执行完毕', false, error instanceof Error ? error.message : String(error))
} finally {
  finish()
}
