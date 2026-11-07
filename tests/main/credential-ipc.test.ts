import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppErrorException, type AppErrorCode } from '../../src/shared/errors'
import { createCredentialStore, type CredentialProtector } from '../../src/main/credentials'
import { createCredentialHandlers, type ApiKeyProbe } from '../../src/main/ipc/credential'
import { createIpcRouter } from '../../src/main/ipc/registry'
import type { LogFields, Logger } from '../../src/main/log'

const FAKE_KEY = 're_TEST_KEY_0123456789abcdef'

const createdDirectories: string[] = []

function makeFilePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'resend-credential-ipc-'))
  createdDirectories.push(directory)
  return join(directory, 'credentials.bin')
}

function fakeProtector(): CredentialProtector {
  return {
    isAvailable: () => true,
    encrypt: async (plain) =>
      Buffer.from([...Buffer.from(plain, 'utf8')].map((byte) => byte ^ 0x27)),
    decrypt: async (encrypted) =>
      Buffer.from([...encrypted].map((byte) => byte ^ 0x27)).toString('utf8'),
  }
}

function recordingLogger(): { logger: Logger; records: LogFields[] } {
  const records: LogFields[] = []
  const logger: Logger = {
    directory: '',
    info: (fields) => records.push(fields),
    warn: (fields) => records.push(fields),
    error: (fields) => records.push(fields),
    child: () => logger,
  }
  return { logger, records }
}

/** A probe that accepts any key unless the test says otherwise. */
function fakeProbe(outcome: 'ok' | AppErrorCode = 'ok') {
  const verify = vi.fn<ApiKeyProbe['verify']>(async () => {
    if (outcome !== 'ok') throw new AppErrorException(outcome, 'probe rejected the key')
  })
  return { verify } as unknown as ApiKeyProbe & { verify: typeof verify }
}

interface Harness {
  route: ReturnType<typeof createIpcRouter>
  file: string
  store: ReturnType<typeof createCredentialStore>
  probe: ReturnType<typeof fakeProbe>
  records: LogFields[]
}

function harness(outcome: 'ok' | AppErrorCode = 'ok'): Harness {
  const file = makeFilePath()
  const store = createCredentialStore({ file, protector: fakeProtector() })
  const probe = fakeProbe(outcome)
  const { logger, records } = recordingLogger()
  const route = createIpcRouter(createCredentialHandlers({ store, probe }), logger)
  return { route, file, store, probe, records }
}

afterEach(() => {
  for (const directory of createdDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('credential.status', () => {
  it('reports false before anything is configured', async () => {
    const { route } = harness()
    expect(await route('credential.status')).toEqual({ ok: true, data: { configured: false } })
  })
})

describe('credential.set', () => {
  it('verifies the key, stores it and reports configured afterwards', async () => {
    const { route, probe } = harness()

    expect(await route('credential.set', { apiKey: FAKE_KEY })).toEqual({
      ok: true,
      data: { verified: true },
    })
    expect(probe.verify).toHaveBeenCalledWith(FAKE_KEY)
    expect(await route('credential.status')).toEqual({ ok: true, data: { configured: true } })
  })

  it('does not store a key the API rejects, and reports AUTH_INVALID', async () => {
    const { route, store } = harness('AUTH_INVALID')

    expect(await route('credential.set', { apiKey: FAKE_KEY })).toEqual({
      ok: false,
      error: { code: 'AUTH_INVALID', message: 'probe rejected the key' },
    })
    expect(await store.read()).toBeNull()
    expect(await route('credential.status')).toEqual({ ok: true, data: { configured: false } })
  })

  it('keeps the previous key when a replacement fails verification', async () => {
    const file = makeFilePath()
    const store = createCredentialStore({ file, protector: fakeProtector() })
    await store.save('re_PREVIOUS_KEY_0123456789')

    const probe = fakeProbe('AUTH_INVALID')
    const { logger } = recordingLogger()
    const route = createIpcRouter(createCredentialHandlers({ store, probe }), logger)

    await route('credential.set', { apiKey: FAKE_KEY })
    expect(await store.read()).toBe('re_PREVIOUS_KEY_0123456789')
  })

  it('rejects a blank key as an invalid argument without calling the API', async () => {
    const { route, probe } = harness()

    expect(await route('credential.set', { apiKey: '' })).toEqual({
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'Invalid arguments for credential.set' },
    })
    expect(probe.verify).not.toHaveBeenCalled()
  })

  it('never writes the key into the credential file or the log', async () => {
    const { route, file, records } = harness()

    await route('credential.set', { apiKey: FAKE_KEY })

    expect(readFileSync(file, 'utf8')).not.toContain(FAKE_KEY)
    expect(JSON.stringify(records)).not.toContain(FAKE_KEY)
  })

  it('reports STORAGE_ERROR and keeps no key when OS protection is unavailable', async () => {
    const file = makeFilePath()
    const store = createCredentialStore({
      file,
      protector: { ...fakeProtector(), isAvailable: () => false },
    })
    const { logger } = recordingLogger()
    const route = createIpcRouter(createCredentialHandlers({ store, probe: fakeProbe() }), logger)

    const result = await route('credential.set', { apiKey: FAKE_KEY })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('STORAGE_ERROR')
    expect(await store.read()).toBeNull()
  })
})

describe('credential.clear', () => {
  it('returns to unconfigured and removes the stored key', async () => {
    const { route, store } = harness()
    await route('credential.set', { apiKey: FAKE_KEY })

    expect(await route('credential.clear')).toEqual({ ok: true, data: undefined })
    expect(await store.read()).toBeNull()
    expect(await route('credential.status')).toEqual({ ok: true, data: { configured: false } })
  })

  it('is idempotent when nothing is configured', async () => {
    const { route } = harness()
    expect(await route('credential.clear')).toEqual({ ok: true, data: undefined })
  })
})
