import type { AppError } from './errors'

/**
 * The IPC contract from `docs/v1-scope.md` §5. This list is the single source of
 * truth: the preload API, the renderer-facing method names and the main-process
 * handler registration are all derived from it, and the contract test fails if
 * any of them drifts.
 */
export const IPC_CHANNELS = [
  'credential.status',
  'credential.set',
  'credential.clear',
  'domain.list',
  'domain.create',
  'domain.verify',
  'sync.run',
  'sync.status',
  'mail.list',
  'mail.get',
  'mail.setFlags',
  'mail.softDelete',
  'mail.restore',
  'mail.emptyTrash',
  'address.list',
  'attachment.download',
  'attachment.reveal',
  'outbound.draft',
  'outbound.send',
  'outbound.list',
  'outbound.resolveUnknown',
  'reply.prepare',
  'backup.export',
  'backup.restore',
  'identity.list',
  'identity.create',
  'identity.setDefault',
  'identity.update',
  'settings.get',
  'settings.set',
] as const

export type IpcChannel = (typeof IPC_CHANNELS)[number]

export type Ok<T> = { ok: true; data: T }
export type Err = { ok: false; error: AppError }
export type Result<T> = Ok<T> | Err

export const ok = <T>(data: T): Ok<T> => ({ ok: true, data })
export const err = (error: AppError): Err => ({ ok: false, error })

export function isIpcChannel(channel: string): channel is IpcChannel {
  return (IPC_CHANNELS as readonly string[]).includes(channel)
}

/** Signature the preload bridge uses to reach the main process. */
export type InvokeIpc = (channel: IpcChannel, payload?: unknown) => Promise<Result<unknown>>

/**
 * Returns the dotted method names of the nested preload API object
 * (`credential.status`, `mail.list`, …) so the contract test can compare the
 * exposed surface with `IPC_CHANNELS` and the placeholder page can count it.
 */
export function flattenApiNames(api: Record<string, unknown>): string[] {
  const names: string[] = []
  for (const [namespace, value] of Object.entries(api)) {
    if (typeof value === 'function') {
      names.push(namespace)
      continue
    }
    if (value !== null && typeof value === 'object') {
      for (const method of Object.keys(value)) names.push(`${namespace}.${method}`)
    }
  }
  return names.sort()
}
