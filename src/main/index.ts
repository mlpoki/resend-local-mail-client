import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getLogger, initAppLogger } from './log'
import { createIpcRouter, registerIpcHandlers } from './ipc/registry'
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
    const router = createIpcRouter({}, logger.child('ipc'))
    registerIpcHandlers(ipcMain, router)
    createMainWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
