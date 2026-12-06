import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import {
  IPC_CHANNELS,
  flattenApiNames,
  ok,
  type Result,
} from '../../src/shared/ipc'
import { CHANNEL_INPUT_SCHEMAS } from '../../src/shared/schemas'
import { createApi } from '../../src/preload/api'
import {
  createIpcRouter,
  registerIpcHandlers,
  type IpcHandlerMap,
  type IpcMainLike,
} from '../../src/main/ipc/registry'
import type { LogFields, Logger } from '../../src/main/log'

const logger: Logger = {
  directory: '',
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
}

/**
 * §5's table, as a literal.
 *
 * **This is the point of the test, and the earlier version lost it.** Comparing the preload surface
 * against `IPC_CHANNELS` is a tautology: both are derived from that one array, so a channel added
 * to it would appear on both sides and pass. The whole job of a contract test is to catch exactly
 * that — a channel appearing without the spec being updated.
 *
 * So the table is transcribed here, independently. Adding a channel now requires editing *this
 * list* too, which is the moment someone has to go and update `docs/v1-scope.md`. Three additions
 * are deliberate and each has a written argument at `IPC_CHANNELS` or in its schema module:
 *
 *  - `mail.openLink` — B-10 / §7.6 needs a main-process route to `shell.openExternal`.
 */
const SECTION_5_CHANNELS = [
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
  'mail.openLink',
  'mail.setFlags',
  'mail.softDelete',
  'mail.restore',
  'mail.permanentDelete',
  'mail.emptyTrash',
  'address.list',
  'address.setPreference',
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
  'identity.delete',
  'settings.get',
  'settings.set',
  'settings.pickSound',
  'settings.soundData',
] as const

describe('preload whitelist', () => {
  it('exposes exactly the channels transcribed from §5', () => {
    const api = createApi(async () => ok(undefined))
    const names = flattenApiNames(api as unknown as Record<string, unknown>)

    expect(names).toEqual([...SECTION_5_CHANNELS].sort())
  })

  it('keeps IPC_CHANNELS in step with the transcribed table', () => {
    // Two independent spellings of one list: this is what makes the transcription above load-bearing
    // rather than a second copy nobody reads.
    expect([...IPC_CHANNELS].sort()).toEqual([...SECTION_5_CHANNELS].sort())
    expect(IPC_CHANNELS).toHaveLength(36)
  })

  it('has a Zod input schema for every whitelisted channel', () => {
    expect(Object.keys(CHANNEL_INPUT_SCHEMAS).sort()).toEqual([...IPC_CHANNELS].sort())
  })
})

describe('IPC router', () => {
  it('throws for a channel outside the table and never reaches a handler', async () => {
    const handler = vi.fn()
    const router = createIpcRouter({ 'mail.explode': handler } as unknown as IpcHandlerMap, logger)

    await expect(router('mail.explode', {})).rejects.toThrow('Unknown IPC channel: mail.explode')
    expect(handler).not.toHaveBeenCalled()
  })

  it('returns INVALID_ARGUMENT for a bad payload and never reaches a handler', async () => {
    const handler = vi.fn()
    const router = createIpcRouter({ 'mail.get': handler }, logger)

    const result = await router('mail.get', { id: 42 })
    expect(result).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for mail.get' },
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects stray arguments on a channel that takes no input', async () => {
    const handler = vi.fn()
    const router = createIpcRouter({ 'credential.status': handler }, logger)

    const result = await router('credential.status', { apiKey: 're_FAKE' })
    expect(result).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for credential.status' },
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('logs only the failing field path, never the rejected payload', async () => {
    const records: LogFields[] = []
    const capturing: Logger = {
      directory: '',
      info: () => {},
      warn: (fields) => records.push(fields),
      error: () => {},
      child: () => capturing,
    }
    const router = createIpcRouter({}, capturing)

    await router('credential.set', {
      apiKey: 'ok',
      leaked: 're_SHOULD_NOT_BE_LOGGED',
    })

    expect(records).toEqual([
      {
        operation: 'credential.set',
        requestId: expect.any(String),
        message: 'Invalid arguments: (root)',
      },
    ])
    expect(JSON.stringify(records)).not.toContain('SHOULD_NOT_BE_LOGGED')
  })

  it('passes the parsed payload and a requestId to the handler', async () => {
    const handler = vi.fn((input: unknown, _context: unknown) => ({ echoed: input }))
    const router = createIpcRouter({ 'mail.get': handler }, logger)

    const result = await router('mail.get', { id: 'abc' })
    expect(result).toEqual({ ok: true, data: { echoed: { id: 'abc' } } })

    const call = handler.mock.calls[0]
    expect(call?.[0]).toEqual({ id: 'abc' })
    expect(call?.[1]).toEqual({ requestId: expect.any(String) })
  })

  it('reports NOT_IMPLEMENTED when the channel has no handler yet', async () => {
    const router = createIpcRouter({}, logger)
    const result = await router('mail.list', { folder: 'inbox' })

    expect(result).toEqual({
      ok: false,
      error: { code: 'NOT_IMPLEMENTED', message: 'Channel mail.list is not implemented yet' },
    })
  })

  it('maps typed handler failures to their AppErrorCode', async () => {
    const router = createIpcRouter(
      {
        'mail.get': () => {
          throw new AppErrorException('AUTH_INVALID', 'Key rejected')
        },
      },
      logger,
    )

    expect(await router('mail.get', { id: 'abc' })).toEqual({
      ok: false,
      error: { code: 'AUTH_INVALID', message: 'Key rejected' },
    })
  })

  it('maps unexpected failures to UNKNOWN_ERROR with a requestId', async () => {
    const router = createIpcRouter(
      {
        'mail.get': () => {
          throw new Error('database is locked')
        },
      },
      logger,
    )

    const result = await router('mail.get', { id: 'abc' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('UNKNOWN_ERROR')
      expect(result.error.message).toMatch(/requestId/)
      expect(result.error.message).not.toContain('database is locked')
    }
  })
})

describe('handler registration', () => {
  it('registers exactly the whitelisted channels', async () => {
    const listeners = new Map<
      string,
      (event: unknown, payload?: unknown) => Promise<Result<unknown>>
    >()
    const ipcMain: IpcMainLike = {
      handle: (channel, listener) => {
        listeners.set(channel, listener)
      },
    }

    const router = createIpcRouter({ 'mail.get': () => ({ subject: 'hi' }) }, logger)
    registerIpcHandlers(ipcMain, router)

    expect([...listeners.keys()].sort()).toEqual([...IPC_CHANNELS].sort())

    const listener = listeners.get('mail.get')
    if (!listener) throw new Error('mail.get was not registered')
    expect(await listener({}, { id: 'abc' })).toEqual({ ok: true, data: { subject: 'hi' } })
  })
})
