import { randomUUID } from 'node:crypto'
import { AppErrorException, type AppError } from '../../shared/errors'
import {
  IPC_CHANNELS,
  err,
  isIpcChannel,
  ok,
  type IpcChannel,
  type Result,
} from '../../shared/ipc'
import { CHANNEL_INPUT_SCHEMAS } from '../../shared/schemas'
import type { Logger } from '../log'

export interface IpcInvokeContext {
  requestId: string
}

/** Handlers return plain data; the router wraps it in `Ok` or maps a thrown error. */
export type IpcHandler = (input: unknown, context: IpcInvokeContext) => unknown | Promise<unknown>

export type IpcHandlerMap = Partial<Record<IpcChannel, IpcHandler>>

export type IpcRouter = (channel: string, payload?: unknown) => Promise<Result<unknown>>

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: unknown, payload?: unknown) => Promise<Result<unknown>>,
  ): void
}

function toAppError(error: unknown, requestId: string): AppError {
  if (error instanceof AppErrorException) {
    return { code: error.code, message: error.message }
  }
  // Never leak an internal message to the renderer; the request id is the way
  // to find the redacted detail in the application log.
  return { code: 'UNKNOWN_ERROR', message: `Unexpected error (requestId: ${requestId})` }
}

/**
 * The single path from renderer to a handler. It refuses channels outside the
 * whitelist, validates every payload with Zod before the handler runs, and
 * turns handler failures into the shared `Err` envelope.
 */
export function createIpcRouter(handlers: IpcHandlerMap, logger?: Logger): IpcRouter {
  return async (channel, payload) => {
    const requestId = randomUUID()

    if (!isIpcChannel(channel)) {
      throw new Error(`Unknown IPC channel: ${channel}`)
    }

    const parsed = CHANNEL_INPUT_SCHEMAS[channel].safeParse(payload)
    if (!parsed.success) {
      // Log field paths only: Zod issues can carry the rejected input, which
      // may be a credential. The payload must never reach the log.
      const fields = parsed.error.issues
        .map((issue) => issue.path.join('.') || '(root)')
        .join(', ')
      logger?.warn({
        operation: channel,
        requestId,
        message: `Invalid arguments: ${fields}`,
      })
      return err({
        code: 'INVALID_ARGUMENT',
        message: `Invalid arguments for ${channel}`,
      })
    }

    const handler = handlers[channel]
    if (!handler) {
      logger?.warn({ operation: channel, requestId, message: 'No handler registered' })
      return err({
        code: 'NOT_IMPLEMENTED',
        message: `Channel ${channel} is not implemented yet`,
      })
    }

    try {
      return ok(await handler(parsed.data, { requestId }))
    } catch (error) {
      logger?.error({ operation: channel, requestId, message: 'Handler failed', error })
      return err(toAppError(error, requestId))
    }
  }
}

/** Registers every whitelisted channel; anything else has no IPC handler at all. */
export function registerIpcHandlers(ipcMain: IpcMainLike, router: IpcRouter): void {
  for (const channel of IPC_CHANNELS) {
    ipcMain.handle(channel, (_event: unknown, payload?: unknown) => router(channel, payload))
  }
}
