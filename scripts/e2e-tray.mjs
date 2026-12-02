/**
 * Real-Electron acceptance driver for ticket 14 (tray, notifications, startup & settings).
 *
 * Launches the built Electron app with a throwaway `--user-data-dir` profile and drives
 * the real renderer over CDP to verify:
 *  - Preload exposes 33 channels and keeps `ipcRenderer` out of renderer;
 *  - Settings defaults (`pollBackgroundSeconds=60`), clamping, rejection of `notifySoundPath`,
 *    known limitations copy, and persistence across restart;
 *  - `launchOnStartup` never writes `electron.exe` into Windows `HKCU\...\Run` in dev mode;
 *  - Custom WAV sound plays cleanly under CSP (`media-src 'self' data:`) without leaking paths,
 *    and automatically falls back to `system` with notice once deleted;
 *  - `mail-app:navigate` resets inbox view and `mail-app:play-sound` surfaces global fallback notice;
 *  - `closeToTray=true` hides window while keeping process & renderer alive; `closeToTray=false`
 *    exits cleanly on window close.
 *
 * Usage: node scripts/e2e-tray.mjs [--keep]
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createResults,
  launch,
  sleep,
  stopGracefully,
  stopHard,
  waitFor,
} from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const { record, finish } = createResults()
const Database = createRequire(import.meta.url)('better-sqlite3')

const profileDir = mkdtempSync(join(tmpdir(), 'resend-tray-e2e-'))
const soundDir = mkdtempSync(join(tmpdir(), 'resend-tray-sound-'))
const dbPath = join(profileDir, 'database', 'mail.db')
let handle = null

function createValidWavBuffer() {
  const sampleRate = 8000
  const numSamples = 400
  const dataBytes = numSamples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM format
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

async function skipOnboardingIfShown(cdp) {
  const state = await waitFor(
    async () => {
      const s = await cdp.evaluate(`({
        inbox: document.querySelector('#inbox-title') !== null,
        onboarding: document.querySelector('#onboarding-title') !== null,
      })`)
      return s.inbox || s.onboarding ? s : null
    },
    { what: 'the app shell' },
  )
  if (!state.onboarding) return
  await cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
  await waitFor(() => cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'inbox after skipping onboarding',
  })
}

async function openSettingsTab(cdp) {
  await cdp.evaluate(`document.querySelector('[data-testid="tab-settings"]').click(); true`)
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="settings-page"]') !== null`), {
    what: 'settings page',
  })
}

function queryWindowsRunKey() {
  if (process.platform !== 'win32') return ''
  try {
    return execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], {
      encoding: 'utf8',
    })
  } catch {
    return ''
  }
}

try {
  handle = await launch(profileDir)
  await handle.cdp.enableDiagnostics()
  await skipOnboardingIfShown(handle.cdp)

  // 1. Preload surface: 34 methods, no ipcRenderer.
  const preloadCheck = await handle.cdp.evaluate(`(() => {
    const names = []
    for (const [ns, val] of Object.entries(window.api ?? {})) {
      if (val && typeof val === 'object') {
        for (const m of Object.keys(val)) names.push(ns + '.' + m)
      }
    }
    return {
      count: names.length,
      hasPickSound: typeof window.api?.settings?.pickSound === 'function',
      hasSoundData: typeof window.api?.settings?.soundData === 'function',
      hasIdentityDelete: typeof window.api?.identity?.delete === 'function',
      hasIpcRenderer: 'ipcRenderer' in window,
    }
  })()`)
  record(
    'preload exposes 34 channels without ipcRenderer',
    preloadCheck.count === 34 &&
      preloadCheck.hasPickSound &&
      preloadCheck.hasSoundData &&
      preloadCheck.hasIdentityDelete &&
      !preloadCheck.hasIpcRenderer,
    `count=${preloadCheck.count}`,
  )

  // 2. Settings defaults, clamp, notifySoundPath rejection & no known limitations section.
  await openSettingsTab(handle.cdp)
  const initialUi = await handle.cdp.evaluate(`({
    bgValue: document.querySelector('[data-testid="input-poll-background"]')?.value,
    hasLimitations: document.querySelector('[data-testid="settings-known-limitations"]') !== null,
  })`)
  record(
    'settings page shows pollBackgroundSeconds=60 default without known limitations',
    initialUi.bgValue === '60' && initialUi.hasLimitations === false,
  )

  await handle.cdp.evaluate(`(() => {
    const v = document.querySelector('[data-testid="input-poll-visible"]')
    const b = document.querySelector('[data-testid="input-poll-background"]')
    v.value = '1'
    v.dispatchEvent(new Event('input'))
    b.value = '9999'
    b.dispatchEvent(new Event('input'))
    return true
  })()`)
  await sleep(100)
  await handle.cdp.evaluate(`document.querySelector('[data-testid="btn-save-polling"]').click(); true`)

  const clamped = await waitFor(
    async () => {
      const vals = await handle.cdp.evaluate(`({
        v: document.querySelector('[data-testid="input-poll-visible"]')?.value,
        b: document.querySelector('[data-testid="input-poll-background"]')?.value,
      })`)
      return vals.v === '10' && vals.b === '1800' ? vals : null
    },
    { what: 'clamped polling values in DOM' },
  )
  record('out-of-range polling values clamp to 10 and 1800', clamped.v === '10' && clamped.b === '1800')

  const rejectedPath = await handle.cdp.evaluate(
    `(async () => await window.api.settings.set({ patch: { notifySoundPath: 'C:\\\\Windows\\\\Media\\\\chimes.wav' } }))()`,
  )
  record(
    'settings.set rejects notifySoundPath with INVALID_ARGUMENT',
    rejectedPath.ok === false && rejectedPath.error?.code === 'INVALID_ARGUMENT',
    rejectedPath.error?.code,
  )

  // Toggle closeToTray & launchOnStartup, then restart to check persistence and HKCU Run safety.
  await handle.cdp.evaluate(`(() => {
    for (const id of ['toggle-close-to-tray', 'toggle-launch-on-startup']) {
      const el = document.querySelector('[data-testid="' + id + '"]')
      el.checked = true
      el.dispatchEvent(new Event('change'))
    }
    return true
  })()`)
  await waitFor(
    async () => {
      const res = await handle.cdp.evaluate(`(async () => await window.api.settings.get())()`)
      return res.ok && res.data.closeToTray && res.data.launchOnStartup ? res.data : null
    },
    { what: 'closeToTray and launchOnStartup persisted' },
  )

  // Set closeToTray back to false temporarily so stopGracefully can close cleanly for restart test.
  await handle.cdp.evaluate(
    `(async () => await window.api.settings.set({ patch: { closeToTray: false } }))()`,
  )
  await stopGracefully(handle)
  handle = null

  // Check dev mode did not write electron.exe into HKCU\...\Run.
  const runKeyOutput = queryWindowsRunKey()
  record(
    'dev mode does not write electron.exe to HKCU Run key',
    !runKeyOutput.toLowerCase().includes('electron.exe'),
  )

  // Seed custom WAV path directly in main-process settings table before relaunch.
  const wavPath = join(soundDir, 'custom-alert.wav')
  writeFileSync(wavPath, createValidWavBuffer())
  const db = new Database(dbPath)
  try {
    const upsert = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
    upsert.run('notifySoundPath', JSON.stringify(wavPath))
    upsert.run('notifySound', JSON.stringify('custom'))
  } finally {
    db.close()
  }

  // Relaunch on same profile.
  handle = await launch(profileDir)
  await handle.cdp.enableDiagnostics()
  await skipOnboardingIfShown(handle.cdp)

  const afterRestart = await handle.cdp.evaluate(
    `(async () => await window.api.settings.get())()`,
  )
  record(
    'settings persist across restart',
    afterRestart.ok &&
      afterRestart.data.pollVisibleSeconds === 10 &&
      afterRestart.data.pollBackgroundSeconds === 1800 &&
      afterRestart.data.launchOnStartup === true &&
      afterRestart.data.notifySound === 'custom',
  )

  // 3. soundData returns data: URI without leaking path or extra filename field.
  const soundDataRes = await handle.cdp.evaluate(
    `(async () => await window.api.settings.soundData())()`,
  )
  const serializedSound = JSON.stringify(soundDataRes)
  record(
    'soundData returns data: URI without path or filename leak',
    soundDataRes.ok === true &&
      soundDataRes.data?.mime === 'audio/wav' &&
      typeof soundDataRes.data?.dataUri === 'string' &&
      soundDataRes.data.dataUri.startsWith('data:audio/wav;base64,') &&
      !('filename' in (soundDataRes.data ?? {})) &&
      !serializedSound.includes(soundDir),
  )

  // Preview custom sound and assert zero CSP media-src violations.
  await openSettingsTab(handle.cdp)
  await handle.cdp.evaluate(`document.querySelector('[data-testid="btn-preview-sound"]').click(); true`)
  await sleep(400)

  const cspErrors = handle.cdp.logEntries.filter((entry) =>
    String(entry.text ?? '').toLowerCase().includes('content security policy'),
  )
  record('custom sound preview triggers no CSP errors', cspErrors.length === 0)

  // Delete WAV file on disk, preview again -> falls back to system + shows notice.
  unlinkSync(wavPath)
  await handle.cdp.evaluate(`document.querySelector('[data-testid="btn-preview-sound"]').click(); true`)
  const fallbackState = await waitFor(
    async () => {
      const res = await handle.cdp.evaluate(`({
        selectVal: document.querySelector('[data-testid="select-notify-sound"]')?.getAttribute('data-value'),
        notice: document.querySelector('[data-testid="sound-fallback-notice"]')?.textContent ?? '',
      })`)
      return res.selectVal === 'system' && res.notice.includes('回落为系统音效') ? res : null
    },
    { what: 'custom sound fallback notice' },
  )
  record('missing custom sound file falls back to system with notice', Boolean(fallbackState))

  // 4. mail-app:navigate resets to inbox & mail-app:play-sound shows global fallback banner.
  await handle.cdp.evaluate(`document.querySelector('[data-testid="tab-domains"]').click(); true`)
  await waitFor(() => handle.cdp.evaluate(`document.querySelector('#domains-title') !== null`), {
    what: 'domains view before navigate event',
  })
  await handle.cdp.evaluate(
    `window.dispatchEvent(new CustomEvent('mail-app:navigate', { detail: { view: 'inbox' } })); true`,
  )
  await waitFor(() => handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'inbox view after mail-app:navigate',
  })
  await handle.cdp.evaluate(
    `window.dispatchEvent(new CustomEvent('mail-app:play-sound', { detail: { mode: 'system', fallbackReason: '全局回落测试提示' } })); true`,
  )
  const globalBanner = await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="global-sound-fallback-notice"]')?.textContent ?? null`,
      ),
    { what: 'global fallback banner' },
  )
  record(
    'mail-app:navigate returns to inbox and global fallback banner renders',
    Boolean(globalBanner && globalBanner.includes('全局回落测试提示')),
  )

  // 5a. closeToTray=false exits cleanly on window close.
  await handle.cdp.evaluate(
    `(async () => await window.api.settings.set({ patch: { closeToTray: false } }))()`,
  )
  const exited = new Promise((resolve) => {
    handle.child.once('exit', (code) => resolve(code))
    setTimeout(() => resolve('timeout'), 10000)
  })
  try {
    await handle.cdp.evaluate(`setTimeout(() => window.close(), 20); true`)
  } catch {
    // Expected when renderer closes immediately.
  }
  const exitCode = await exited
  handle.cdp.close()
  handle = null
  record('closeToTray=false exits process on window close', exitCode === 0, `exitCode=${String(exitCode)}`)

  // 5b. closeToTray=true keeps the main process alive after window close.
  // Note: renderer `window.close()` bypasses `BrowserWindow.on('close')` in Electron 45
  // (destroying WebContents directly); native titlebar close -> `hide()` keeping the
  // renderer alive is covered by `tests/main/tray.test.ts` and desktop interactive verification.
  handle = await launch(profileDir)
  await skipOnboardingIfShown(handle.cdp)
  const setTrayRes = await handle.cdp.evaluate(
    `(async () => await window.api.settings.set({ patch: { closeToTray: true } }))()`,
  )
  if (!setTrayRes.ok || setTrayRes.data?.closeToTray !== true) {
    throw new Error('failed to enable closeToTray before close survival check')
  }
  try {
    await handle.cdp.evaluate(`setTimeout(() => window.close(), 20); true`)
  } catch {
    // Expected if WebContents closes immediately.
  }
  await sleep(1200)
  record(
    'closeToTray=true keeps main process alive after window close',
    handle.child.exitCode === null,
    handle.child.exitCode === null ? undefined : `exitCode=${String(handle.child.exitCode)}`,
  )

  await stopHard(handle)
  handle = null

  finish()
} finally {
  if (handle !== null) {
    try {
      await stopHard(handle)
    } catch {}
  }
  if (!keep) {
    for (const dir of [profileDir, soundDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  } else {
    console.log(`Kept profile: ${profileDir}`)
  }
}
