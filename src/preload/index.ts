import { contextBridge, ipcRenderer } from 'electron'
import { createApi } from './api'
import { APP_EVENT_CHANNELS, RENDERER_EVENT_NAMES } from '../shared/settings'
import type { Result } from '../shared/ipc'

// `contextBridge` is the only way the renderer reaches the main process. The
// exposed object contains the 33 whitelisted methods and nothing else — in
// particular no `ipcRenderer`, no `require` and no `process`.
const api = createApi(
  (channel, payload) => ipcRenderer.invoke(channel, payload) as Promise<Result<unknown>>,
)

contextBridge.exposeInMainWorld('api', api)

// One-way main-to-renderer signals forwarded as DOM CustomEvents so `window.api`
// remains strictly equal to the 33-channel whitelist.
function dispatchHostEvent(type: string, detail: unknown): void {
  const target = globalThis as unknown as {
    dispatchEvent?: (event: unknown) => boolean
    CustomEvent?: new (eventType: string, init?: { detail?: unknown }) => unknown
  }
  if (typeof target.dispatchEvent === 'function' && typeof target.CustomEvent === 'function') {
    target.dispatchEvent(new target.CustomEvent(type, { detail }))
  }
}

ipcRenderer.on(APP_EVENT_CHANNELS.navigate, (_event, payload: unknown) => {
  dispatchHostEvent(RENDERER_EVENT_NAMES.navigate, payload)
})

ipcRenderer.on(APP_EVENT_CHANNELS.playSound, (_event, payload: unknown) => {
  dispatchHostEvent(RENDERER_EVENT_NAMES.playSound, payload)
})
