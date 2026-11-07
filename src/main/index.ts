import { app, BrowserWindow, ipcMain, safeStorage } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAuditWriter } from './core/audit'
import { createDomainService } from './core/domains'
import { createCredentialStore, createSafeStorageProtector, type CredentialStore } from './credentials'
import { createDomainRepository } from './db/domains.repo'
import { closeDatabase, openDatabase, type MailDatabase } from './db'
import { getLogger, initAppLogger } from './log'
import { createCredentialHandlers } from './ipc/credential'
import { createDomainHandlers } from './ipc/domain'
import { createIpcRouter, registerIpcHandlers, type IpcHandlerMap } from './ipc/registry'
import { AppErrorException } from '../shared/errors'
import { createSdkApiKeyProbe } from './resend/sdk-probe'
import { createSdkProvider } from './resend/sdk-provider'
import type { DomainProvider } from './resend/provider'
import { acquireSingleInstance, focusMainWindow } from './single-instance'
import { buildWindowOptions, isAllowedNavigation } from './window'

const preloadPath = join(__dirname, '../preload/index.cjs')
const rendererFile = join(__dirname, '../renderer/index.html')
const rendererUrl = process.env['ELECTRON_RENDERER_URL']
// Production navigates to the bundled document; development to the dev server.
const rendererBase = rendererUrl ?? pathToFileURL(rendererFile).href

initAppLogger(join(app.getPath('userData'), 'logs'))
const logger = getLogger()

let mainWindow: BrowserWindow | null = null
let database: MailDatabase | null = null

/**
 * The archive lives under `userData` (`docs/v1-scope.md` §3); there is no
 * location picker.
 *
 * A failure here is fatal for the session: without a schema every later feature
 * would be operating on nothing, so it is logged and rethrown. The startup chain
 * below catches it and exits rather than continuing half-initialised.
 */
function openArchive(): MailDatabase {
  const path = join(app.getPath('userData'), 'database', 'mail.db')
  try {
    const opened = openDatabase({ path })
    logger.info({ module: 'db', operation: 'open', message: 'Archive database ready' })
    return opened
  } catch (error) {
    logger.error({ module: 'db', operation: 'open', error })
    throw error
  }
}

function bringExistingWindowForward(): void {
  // Windows blocks background apps from taking the foreground on their own;
  // this only runs in the lock holder while the user is launching the app again.
  app.focus({ steal: true })
  const focused = focusMainWindow(mainWindow)
  logger.info({
    module: 'single-instance',
    operation: 'second-instance',
    message: `Existing window focused: ${String(focused)}`,
  })
}

function createMainWindow(): void {
  const window = new BrowserWindow(buildWindowOptions(preloadPath))
  mainWindow = window

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, rendererBase)) {
      logger.warn({ module: 'window', operation: 'blocked-navigation', message: url })
      event.preventDefault()
    }
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    logger.error({
      module: 'window',
      operation: 'render-process-gone',
      message: details.reason,
    })
  })

  window.once('ready-to-show', () => window.show())
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })

  const loading = rendererUrl
    ? window.loadURL(rendererUrl)
    : window.loadFile(rendererFile)
  loading.catch((error: unknown) => {
    logger.error({ module: 'window', operation: 'load-renderer', error })
  })
}

/**
 * Everything the IPC router can serve, assembled here so each feature module
 * stays free of Electron imports.
 *
 * The credential store is created up front, but it only reads from disk on
 * demand, so an unconfigured machine pays nothing for it.
 *
 * The domain provider is created *per call*, not once at startup: it needs the
 * API key, and the key can change (or be cleared) while the app is running.
 * Building it lazily is what makes "save a new key, then refresh the domain page"
 * use the new key instead of the one that happened to be present at launch.
 */
function buildHandlers(archive: MailDatabase): IpcHandlerMap {
  const store = createCredentialStore({
    file: join(app.getPath('userData'), 'credentials', 'api-key.json'),
    protector: createSafeStorageProtector(safeStorage),
  })
  // §7.9: credential and domain writes are audited. A missing archive would be
  // fatal before this point, so the writer always has its table.
  const audit = createAuditWriter({ database: archive })
  const repository = createDomainRepository({ database: archive })

  return {
    ...createCredentialHandlers({
      store,
      probe: createSdkApiKeyProbe(),
      audit,
      logger: logger.child('credential'),
    }),

    ...createDomainHandlers({
      service: createDomainService({
        // Resolved per call: the provider needs the API key, and the key can be
        // replaced or cleared while the app runs. Caching it would make the
        // domain page keep using the key that happened to exist at startup.
        provider: () => providerFromStore(store),
        repository,
        audit,
        logger: logger.child('domain'),
      }),
    }),
  }
}

/**
 * Builds a domain provider for the currently stored key.
 *
 * An unconfigured app gets `AUTH_INVALID` rather than a request with an empty
 * key: §8 routes that code to the credential banner, which is the action the
 * user actually needs to take.
 */
async function providerFromStore(store: CredentialStore): Promise<DomainProvider> {
  const apiKey = await store.read()
  if (apiKey === null || apiKey.length === 0) {
    throw new AppErrorException(
      'AUTH_INVALID',
      'No API key is configured. Add one in the credential settings.',
    )
  }
  return createSdkProvider({ apiKey })
}

const hasLock = acquireSingleInstance({
  requestLock: () => app.requestSingleInstanceLock(),
  // The lock holder receives `second-instance` below and focuses its window;
  // this process cannot reach the other window, so it only quits.
  focusWindow: () => {},
  quit: () => app.quit(),
})

if (hasLock) {
  app.on('second-instance', bringExistingWindowForward)

  void app.whenReady().then(() => {
    database = openArchive()
    const router = createIpcRouter(buildHandlers(database), logger.child('ipc'))
    registerIpcHandlers(ipcMain, router)
    createMainWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  }).catch((error: unknown) => {
    // No archive means no app: without a window the process would linger as a
    // silent zombie. The failure is already logged; exit so the user sees it.
    logger.error({ module: 'app', operation: 'startup', error })
    app.exit(1)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', () => {
    if (database !== null) {
      closeDatabase(database)
      database = null
    }
  })
}
