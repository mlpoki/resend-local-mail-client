import { describe, expect, it } from 'vitest'
import { APP_ERROR_CODES } from '../../src/shared/errors'
import {
  IpcFailure,
  callIpc,
  describeCode,
  describeFailure,
  expectOk,
} from '../../src/renderer/lib/api'

describe('IPC envelope helpers', () => {
  it('returns the data of an Ok envelope', async () => {
    expect(expectOk({ ok: true, data: { configured: true } })).toEqual({ configured: true })
    expect(await callIpc(async () => ({ ok: true, data: 42 }))).toBe(42)
  })

  it('throws an IpcFailure carrying the shared code, not the raw message', async () => {
    let thrown: unknown
    try {
      await callIpc(async () => ({
        ok: false,
        error: { code: 'AUTH_INVALID', message: 'internal detail from main' },
      }))
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(IpcFailure)
    expect((thrown as IpcFailure).code).toBe('AUTH_INVALID')
  })
})

describe('user-facing error copy', () => {
  it('has copy for every error code in the shared contract', () => {
    for (const code of APP_ERROR_CODES) {
      expect(describeCode(code)).toBeTruthy()
      expect(describeCode(code)).not.toContain('undefined')
    }
  })

  it('maps by code, so an internal message never reaches the user', () => {
    const failure = new IpcFailure('AUTH_INVALID', 'API key is invalid [req abc]')
    const copy = describeFailure(failure)

    expect(copy).toBe(describeCode('AUTH_INVALID'))
    expect(copy).not.toContain('req abc')
    expect(copy).toContain('Key 无效')
  })

  it('does not make a network failure read like a bad key', () => {
    const network = describeCode('NETWORK_ERROR')
    expect(network).not.toBe(describeCode('AUTH_INVALID'))
    expect(network).toContain('网络')
  })

  it('keeps a local, non-IPC error message because main did not withhold it', () => {
    expect(describeFailure(new Error('IPC bridge is unavailable'))).toBe('IPC bridge is unavailable')
  })

  it('falls back to generic copy for a non-error value', () => {
    expect(describeFailure(undefined)).toBe(describeCode('UNKNOWN_ERROR'))
  })
})
