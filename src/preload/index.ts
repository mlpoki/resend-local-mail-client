import { contextBridge, ipcRenderer } from 'electron'
import { createApi } from './api'
import type { Result } from '../shared/ipc'

// `contextBridge` is the only way the renderer reaches the main process. The
// exposed object contains the 30 whitelisted methods and nothing else — in
// particular no `ipcRenderer`, no `require` and no `process`.
const api = createApi(
  (channel, payload) => ipcRenderer.invoke(channel, payload) as Promise<Result<unknown>>,
)

contextBridge.exposeInMainWorld('api', api)
