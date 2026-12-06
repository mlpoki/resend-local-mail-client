import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  shell,
  Tray,
} from 'electron'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { auditAction, createAuditWriter } from './core/audit'
import { createAttachmentService } from './core/attachments'
import { createDomainService } from './core/domains'
import { createIdentityService } from './core/identities'
import { createOutboundDraftService } from './core/outbound'
import { createReplyService } from './core/reply'
import { createResolveUnknownService } from './core/resolve-unknown'
import { createSendService } from './core/send'
import type { HttpFetch } from './core/http-bytes'
import { createSyncService, type SyncService } from './core/sync/service'
import { createInlineImageInliner, type InlineImageFetch } from './core/sync/inline-images'
import { planStartupSync } from './core/sync/startup'
import { createCredentialStore, createSafeStorageProtector, type CredentialStore } from './credentials'
import { createAttachmentRepository } from './db/attachments.repo'
import { createDomainRepository } from './db/domains.repo'
import { createIdentityRepository } from './db/identities.repo'
import { getReplySourceEmail } from './db/mail-detail.query'
import { createMailRepository } from './db/mail.repo'
import { createOutboundRepository } from './db/outbound.repo'
import { createSyncStateRepository } from './db/sync-state.repo'
import { closeDatabase, openDatabase, type MailDatabase } from './db'
import { getLogger, initAppLogger } from './log'
import { createAttachmentHandlers } from './ipc/attachment'
import { createAddressHandlers } from './ipc/address'
import { createCredentialHandlers } from './ipc/credential'
import { createDomainHandlers } from './ipc/domain'
import { createIdentityHandlers } from './ipc/identity'
import { createMailDetailHandlers } from './ipc/mail-detail'
import { createMailFlagHandlers } from './ipc/mail-flags'
import { createMailLinkHandlers } from './ipc/mail-link'
import { createMailListHandlers } from './ipc/mail-list'
import { createOutboundDraftHandlers } from './ipc/outbound-draft'
import { createOutboundListHandlers } from './ipc/outbound-list'
import { createOutboundResolveHandlers } from './ipc/outbound-resolve'
import { createOutboundSendHandlers } from './ipc/outbound-send'
import { createReplyHandlers } from './ipc/reply'
import { createSettingsHandlers } from './ipc/settings'
import { createSyncHandlers } from './ipc/sync'
import { createIpcRouter, registerIpcHandlers, type IpcHandlerMap } from './ipc/registry'
import { AppErrorException } from '../shared/errors'
import { APP_EVENT_CHANNELS } from '../shared/settings'
import type { AppNavigatePayload, AppPlaySoundPayload } from '../shared/schemas/settings'
import { createExternalLinkOpener } from './external-links'
import { createAppLifecycle, type AppLifecycle } from './lifecycle'
import { createMailNotifier } from './notifications'
import { createSdkApiKeyProbe } from './resend/sdk-probe'
import { createSdkProvider } from './resend/sdk-provider'
import { createSettingsStore, type SettingsStore } from './settings'
import { acquireSingleInstance, focusMainWindow } from './single-instance'
import { SOUND_FILE_EXTENSIONS, validateSoundFile } from './sound'
import { applyLaunchOnStartup } from './startup'
import { createAppIconPng } from './app-icon'
import { createAppTray, type AppTray } from './tray'
import { APP_USER_MODEL_ID, buildWindowOptions, isAllowedNavigation } from './window'
import type { SyncScheduler } from './core/sync/scheduler'

const preloadPath = join(__dirname, '../preload/index.cjs')
const rendererFile = join(__dirname, '../renderer/index.html')
const rendererUrl = process.env['ELECTRON_RENDERER_URL']
// Production navigates to the bundled document; development to the dev server.
const rendererBase = rendererUrl ?? pathToFileURL(rendererFile).href
const appIcon = app.isPackaged && process.platform === 'win32'
  ? nativeImage.createFromPath(join(process.resourcesPath, 'app.ico'))
  : nativeImage.createFromBuffer(createAppIconPng(256))

initAppLogger(join(app.getPath('userData'), 'logs'))
const logger = getLogger()

let mainWindow: BrowserWindow | null = null
let database: MailDatabase | null = null
let scheduler: SyncScheduler | null = null
let lifecycle: AppLifecycle | null = null
let tray: AppTray | null = null
let lastLaunchOnStartup: boolean | null = null
const activeNotifications = new Set<Notification>()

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
  const window = new BrowserWindow(buildWindowOptions(preloadPath, appIcon))
  mainWindow = window

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    /**
     * The last gate on a mail-body link (§7.6).
     *
     * Two earlier gates exist — the frame's bootstrap calls `preventDefault`, and the page asks
     * the user before calling `mail.openLink` — but both run inside the renderer, which is where
     * a mail's markup lives. This one runs in the main process, so a link that got past the
     * others still cannot turn the app window into a browser.
     */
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

  /**
   * Focus drives the poll rate (B-13: 可见 60s / 失焦 5min).
   *
   * `blur` / `focus` are the OS-level truth for "is the user looking at us"; the
   * minimize/restore pair covers the case where the window is parked without ever
   * reporting a blur.
   */
  window.on('focus', () => scheduler?.setFocused(true))
  window.on('blur', () => scheduler?.setFocused(false))
  window.on('minimize', () => scheduler?.setFocused(false))
  window.on('restore', () => {
    if (window.isFocused()) scheduler?.setFocused(true)
  })
  window.on('hide', () => scheduler?.setFocused(false))
  window.on('show', () => {
    if (window.isFocused()) scheduler?.setFocused(true)
  })
  window.on('close', (event) => {
    lifecycle?.handleWindowClose(event)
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

/** The pieces `buildHandlers` assembles, plus the service startup needs. */
interface AppServices {
  handlers: IpcHandlerMap
  sync: SyncService
  syncState: ReturnType<typeof createSyncStateRepository>
  settings: SettingsStore
}

function syncStartupRegistration(enabled: boolean): void {
  if (lastLaunchOnStartup === enabled) return
  lastLaunchOnStartup = enabled
  const outcome = applyLaunchOnStartup(enabled, {
    isPackaged: app.isPackaged,
    // The portable launcher extracts Electron to a temporary directory.
    execPath: process.env['PORTABLE_EXECUTABLE_FILE'] ?? process.execPath,
    setLoginItemSettings: (options) => app.setLoginItemSettings(options),
  })
  if (!outcome.applied) {
    logger.info({
      module: 'startup',
      operation: 'launchOnStartup',
      message: `Skipped (${outcome.reason}) for launchOnStartup=${String(enabled)}`,
    })
  }
}

function isMainWindowForeground(): boolean {
  if (mainWindow === null || mainWindow.isDestroyed()) return false
  return mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()
}

function sendToMainWindow(channel: string, payload: AppNavigatePayload | AppPlaySoundPayload): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return
  mainWindow.webContents.send(channel, payload)
}

function showDesktopNotification(options: {
  title: string
  body: string
  silent: true
  onClick: () => void
}): void {
  const notification = new Notification({
    title: options.title,
    body: options.body,
    silent: options.silent,
    icon: appIcon,
  })
  activeNotifications.add(notification)
  const release = () => {
    activeNotifications.delete(notification)
  }
  notification.on('click', () => {
    release()
    options.onClick()
  })
  notification.on('close', release)
  notification.show()
}

/**
 * Everything the IPC router can serve, assembled here so each feature module
 * stays free of Electron imports.
 *
 * The credential store is created up front, but it only reads from disk on
 * demand, so an unconfigured machine pays nothing for it.
 *
 * The Receiving provider is created *per run*, not once at startup: it needs the
 * API key, and the key can change (or be cleared) while the app is running. That is
 * what makes "save a new key, then sync" use the new key rather than the one that
 * happened to be present at launch.
 */
function buildServices(archive: MailDatabase): AppServices {
  const store = createCredentialStore({
    file: join(app.getPath('userData'), 'credentials', 'api-key.json'),
    protector: createSafeStorageProtector(safeStorage),
  })
  // §7.9: credential and domain writes are audited. A missing archive would be
  // fatal before this point, so the writer always has its table.
  const audit = createAuditWriter({ database: archive })
  const domainRepository = createDomainRepository({ database: archive })
  const identityRepository = createIdentityRepository({ database: archive })
  const mailRepository = createMailRepository({
    database: archive,
    warn: (error) => logger.warn({ module: 'database', operation: 'vacuum', error }),
  })
  const outboundRepository = createOutboundRepository({ database: archive })
  const attachmentRepository = createAttachmentRepository({ database: archive })
  const syncState = createSyncStateRepository({ database: archive })
  const settingsStore = createSettingsStore({ database: archive })

  syncStartupRegistration(settingsStore.get().launchOnStartup)
  settingsStore.subscribe((next) => {
    syncStartupRegistration(next.launchOnStartup)
  })

  const notifier = createMailNotifier({
    settings: settingsStore,
    isWindowForeground: isMainWindowForeground,
    isSupported: () => Notification.isSupported(),
    showNotification: showDesktopNotification,
    onOpenInbox: (mailId) => {
      lifecycle?.restoreWindow()
      sendToMainWindow(APP_EVENT_CHANNELS.navigate, {
        view: 'inbox',
        ...(mailId === undefined ? {} : { mailId }),
      })
    },
    playSystemSound: () => shell.beep(),
    playCustomSound: () => sendToMainWindow(APP_EVENT_CHANNELS.playSound, { mode: 'custom' }),
    hasValidCustomSound: async (filePath) => (await validateSoundFile(filePath)) !== null,
    onSoundFallback: (reason) =>
      sendToMainWindow(APP_EVENT_CHANNELS.playSound, { mode: 'system', fallbackReason: reason }),
  })

  // §6.1 rule 4 & §7.9: any send left mid-flight from a prior crash becomes `unknown` and is audited.
  const downgradedIds = outboundRepository.downgradeStaleSending()
  if (downgradedIds.length > 0) {
    for (const staleId of downgradedIds) {
      auditAction(audit, logger.child('outbound'), {
        action: 'outbound.startupDowngrade',
        actor: 'system',
        target: staleId,
        result: 'ok',
      })
    }
    logger.warn({
      module: 'outbound',
      operation: 'startup.downgrade',
      message: `Downgraded ${String(downgradedIds.length)} stale sending record(s) to unknown`,
    })
  }

  const outboundDraftService = createOutboundDraftService({
    repository: outboundRepository,
    identities: identityRepository,
    audit,
    logger: logger.child('outbound'),
  })
  const sendService = createSendService({
    repository: outboundRepository,
    domains: domainRepository,
    provider: () => providerFromStore(store),
    audit,
    logger: logger.child('outbound'),
  })
  const resolveUnknownService = createResolveUnknownService({
    repository: outboundRepository,
    sendService,
    audit,
    logger: logger.child('outbound'),
  })
  const replyService = createReplyService({
    readEmail: (emailId) => getReplySourceEmail(archive, emailId),
    domains: domainRepository,
    identities: identityRepository,
  })

  const sync = createSyncService({
    provider: () => providerFromStore(store),
    repository: mailRepository,
    syncState,
    settings: settingsStore,
    mailCount: () =>
      (archive.prepare('SELECT COUNT(*) AS n FROM received_emails').get() as { n: number }).n,
    /**
     * Whether a receiving channel exists, from the local mirror of
     * `capabilities.receiving` — never from an empty mail list (A-09, A-10).
     *
     * `null` when nothing is known yet: an empty table on a fresh install is
     * reported as "not known" rather than "no channel", so the inbox says "还没配置"
     * instead of blaming the user's Resend setup.
     */
    receiving: async () => {
      const domains = domainRepository.list()
      if (domains.length === 0) return null
      return domains.some((domain) => domain.canReceive)
    },
    // B-05: archived bodies carry their inline images as `data:` URIs. Created once —
    // it resolves the provider per image, so a replaced key is still honoured.
    inlineImages: inlineImagesForStore(store),
    onNewMails: (mails) => notifier.notifyNewMails(mails),
    logger: logger.child('sync'),
  })

  scheduler = sync.createScheduler()

  const handlers: IpcHandlerMap = {
    ...createCredentialHandlers({
      store,
      probe: createSdkApiKeyProbe(),
      audit,
      logger: logger.child('credential'),
      /**
       * A newly saved key must produce mail promptly.
       *
       * The launch pass already ran — before any key existed — and failed with
       * `AUTH_INVALID`, so the scheduler's next tick is up to a minute away. §9's
       * "30 秒内都出现" applies to this run more than any other: it is the first one
       * every new user has. Clearing the key triggers a run too, which records the
       * expected `AUTH_INVALID` instead of leaving a stale success on screen.
       */
      onCredentialChanged: () => {
        void sync.run({ full: false }).catch((error: unknown) => {
          logger.warn({ module: 'sync', operation: 'post-credential', error })
        })
      },
    }),

    ...createDomainHandlers({
      service: createDomainService({
        provider: () => providerFromStore(store),
        repository: domainRepository,
        audit,
        logger: logger.child('domain'),
      }),
    }),

    ...createSettingsHandlers({
      store: settingsStore,
      pickSoundFile: async () => {
        const dialogOptions = {
          title: '选择来信提示音',
          properties: ['openFile' as const],
          filters: [{ name: '音频文件', extensions: SOUND_FILE_EXTENSIONS }],
        }
        const result =
          mainWindow !== null && !mainWindow.isDestroyed()
            ? await dialog.showOpenDialog(mainWindow, dialogOptions)
            : await dialog.showOpenDialog(dialogOptions)
        if (result.canceled || result.filePaths.length === 0) return null
        return result.filePaths[0] ?? null
      },
    }),
    ...createSyncHandlers({ service: sync }),

    /**
     * Ticket 11: sender identities (`docs/v1-scope.md` §5's four `identity.*` channels).
     *
     * No provider is involved on purpose. Whether an identity may be used as From is
     * read from the local `domains` mirror (`can_send` + `status`), which every domain
     * refresh keeps current (`技术设计案` §6.2).
     */
    ...createIdentityHandlers({
      service: createIdentityService({
        domains: domainRepository,
        repository: identityRepository,
        // §7.9: identity writes are user writes, so they land in `audit_logs`.
        audit,
        logger: logger.child('identity'),
      }),
    }),

    ...createOutboundDraftHandlers({ service: outboundDraftService }),
    ...createOutboundSendHandlers({ service: sendService }),
    ...createOutboundListHandlers({ repository: outboundRepository }),
    ...createOutboundResolveHandlers({ service: resolveUnknownService }),
    ...createReplyHandlers({ service: replyService }),

    /**
     * Ticket 09: the list, its search/filter, its flags, and the address chips.
     *
     * `mail.list` and `address.list` take the archive directly rather than a service: they
     * are read-only queries with no policy of their own, and the folder mapping lives in
     * `db/mail.query.ts` where `scripts/bench-search.ts` can reach it without Electron.
     * `mail.setFlags` goes through the repository because it owns the partial-update rule
     * and the `DATABASE_ERROR` mapping B-12's rollback depends on.
     */
    ...createMailListHandlers({ database: archive }),
    ...createMailFlagHandlers({
      repository: mailRepository,
      // §7.9: a flag write is a user write, so it lands in `audit_logs` like the others.
      audit,
      logger: logger.child('mail'),
      unlinkFile: unlink,
    }),
    ...createAddressHandlers({
      database: archive,
      audit,
      logger: logger.child('address'),
    }),
    /**
     * Ticket 10: the detail and the one route from a mail body to the system browser.
     *
     * `mail.get` reads the archive directly for the same reason `mail.list` does — a read with
     * no policy of its own — and the query lives in `db/mail-detail.query.ts` so it is callable
     * outside Electron.
     *
     * `mail.openLink` is the app's only caller of `shell.openExternal`. The opener is built once
     * here rather than in the handler so the single-argument surface (`openExternal` and nothing
     * else) is fixed at the composition root: a handler cannot reach for `shell.openPath`.
     */
    ...createMailDetailHandlers({ database: archive }),
    ...createMailLinkHandlers({
      opener: createExternalLinkOpener({
        openExternal: (url) => shell.openExternal(url),
      }),
    }),
    ...createAttachmentHandlers({
      service: createAttachmentService({
        // §4.5's directory: a sibling of `database/` and `logs/` under `userData`, so a
        // backup that walks `userData` picks it up and a "where are my files" question
        // has one answer.
        root: join(app.getPath('userData'), 'attachments'),
        repository: attachmentRepository,
        provider: async () => providerFromStore(store),
        fetch: downloadFetch,
        // `showItemInFolder` and nothing else. The type only has this method, so a later
        // `openPath` would be a compile error rather than a quiet security regression.
        shell: { showItemInFolder: (path) => shell.showItemInFolder(path) },
        // §7.9: a download writes a file outside the database, so it is audited.
        audit,
        logger: logger.child('attachment'),
      }),
    }),
  }

  return { handlers, sync, syncState, settings: settingsStore }
}

/**
 * Builds a provider for the currently stored key.
 *
 * An unconfigured app gets `AUTH_INVALID` rather than a request with an empty
 * key: §8 routes that code to the credential banner, which is the action the
 * user actually needs to take.
 */
async function providerFromStore(store: CredentialStore) {
  const apiKey = await store.read()
  if (apiKey === null || apiKey.length === 0) {
    throw new AppErrorException(
      'AUTH_INVALID',
      '还没有配置 API Key，请先在凭据设置里填写。',
    )
  }
  return createSdkProvider({ apiKey })
}

/**
 * The B-05 inliner, bound to the key that is current *now*.
 *
 * Two things are deliberate:
 *
 *  1. **The provider is resolved per image, not per sync.** The key can be replaced
 *     while the app runs, and a cached client would keep using the old one — the same
 *     rule `providerFromStore` exists for.
 *  2. **The signed URL comes from the attachment endpoint.** V-001 §4 measured that
 *     the detail's embedded refs carry no `download_url` at all, so `resolveUrl` has
 *     to call `getInboundAttachment`; `fetch` then downloads the bytes it names.
 *
 * A failure resolving or downloading is per-image: `inlineCidImages` records a skip
 * and the mail still archives, so nothing here needs to swallow errors itself.
 */
function inlineImagesForStore(store: CredentialStore): InlineImageFetch {
  return createInlineImageInliner({
    resolveUrl: async (resendEmailId, attachmentId) => {
      const provider = await providerFromStore(store)
      const attachment = await provider.getInboundAttachment(resendEmailId, attachmentId)
      return { downloadUrl: attachment.downloadUrl }
    },
    fetch: downloadFetch,
  })
}

/**
 * One `fetch` adapter for every signed-URL download (B-05 and B-06).
 *
 * Deliberately a plain `fetch` and not the SDK's downloader — the signed URL is a
 * pre-authorised CDN link (V-001 §4), so it carries no credential and must not carry one.
 * Both features share this one adapter so `core` never reaches for a global and a test can
 * serve bytes without a server.
 */
const downloadFetch: HttpFetch = async (url) => {
  const response = await fetch(url)
  return {
    ok: response.ok,
    status: response.status,
    arrayBuffer: async () => response.arrayBuffer(),
  }
}

/**
 * The launch sequence: one compensation pass, then the polling loop.
 *
 * **One pass, not two.** An earlier version called `runStartupSync` *and* started the
 * scheduler, so both ran concurrently; the loser was refused as "busy" and — at the
 * time — reported `ok`, which made a dropped round look like a clean one. Now the
 * scheduler owns the launch pass: it reads `syncOnLaunch`, and B-14's
 * `planStartupSync` decides whether that pass is the cheap scan or the full
 * compensation.
 *
 * `syncOnLaunch` is honoured rather than bypassed. The old code called
 * `runStartupSync` unconditionally, so the switch only suppressed a *second* pass — the
 * user's "do not sync on launch" was being ignored by the pass that actually mattered
 * (and `tests/core/startup.test.ts` locked that bypass in, which is why it survived).
 *
 * The pass is not awaited: B-14's compensation is a background activity, and blocking
 * the window on a slow network would make "冷启动 < 3s" depend on Resend. The status bar
 * reports the outcome either way, because every round is recorded in `sync_state`.
 */
function startSync(services: AppServices): void {
  const record = services.syncState.read()
  // B-14's decision, made once here: the scheduler knows when to run, not what kind of
  // pass to run first. Reading two fields once also keeps `lastSuccessAt` and `status`
  // from being taken from two different snapshots.
  const plan = planStartupSync({ lastSuccessAt: record.lastSuccessAt, status: record.status })

  logger.info({
    module: 'sync',
    operation: 'sync.startup',
    message: plan.full ? `Full compensation scan (${plan.reason})` : 'Incremental sync',
  })

  scheduler?.start({ startupFull: plan.full })
}

const hasLock = acquireSingleInstance({
  requestLock: () => app.requestSingleInstanceLock(),
  // The lock holder receives `second-instance` below and focuses its window;
  // this process cannot reach the other window, so it only quits.
  focusWindow: () => {},
  quit: () => app.quit(),
})

if (hasLock) {
  if (app.isPackaged && process.platform === 'win32') {
    app.setAppUserModelId(APP_USER_MODEL_ID)
  }
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

  app.on('second-instance', bringExistingWindowForward)

  void app.whenReady().then(() => {
    Menu.setApplicationMenu(null)
    database = openArchive()
    const services = buildServices(database)
    lifecycle = createAppLifecycle({
      settings: services.settings,
      getWindow: () => mainWindow,
      onWindowHidden: () => scheduler?.setFocused(false),
      onWindowShown: () => {
        if (mainWindow?.isFocused()) scheduler?.setFocused(true)
      },
      quit: () => app.quit(),
    })

    tray = createAppTray({
      createTray: (iconDataUrl) => new Tray(nativeImage.createFromDataURL(iconDataUrl)),
      buildMenu: (template) => Menu.buildFromTemplate(template),
      openPath: (targetPath) => shell.openPath(targetPath),
      userDataDir: app.getPath('userData'),
      onShowWindow: () => lifecycle?.restoreWindow(),
      onSyncNow: () => {
        void services.sync.run({ full: false }).catch((error: unknown) => {
          logger.warn({ module: 'tray', operation: 'sync-now', error })
        })
      },
      onQuit: () => lifecycle?.requestQuit(),
      logger: logger.child('tray'),
    })

    const router = createIpcRouter(services.handlers, logger.child('ipc'))
    registerIpcHandlers(ipcMain, router)
    createMainWindow()
    startSync(services)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  }).catch((error: unknown) => {
    // No archive means no app: without a window the process would linger as a
    // silent zombie. The failure is already logged; exit so the user sees it.
    logger.error({ module: 'app', operation: 'startup', error })
    app.exit(1)
  })

  app.on('before-quit', () => {
    lifecycle?.markQuitting()
  })

  app.on('window-all-closed', () => {
    lifecycle?.handleWindowAllClosed()
  })

  app.on('will-quit', () => {
    tray?.destroy()
    tray = null
    scheduler?.stop()
    scheduler = null
    if (database !== null) {
      closeDatabase(database)
      database = null
    }
  })
}
