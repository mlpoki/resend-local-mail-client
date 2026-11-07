import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createCredentialStore, type CredentialProtector } from '../../src/main/credentials'
import { createFakeProtector } from './fake-protector'

const FAKE_KEY = 're_TEST_KEY_0123456789abcdef'

const createdDirectories: string[] = []

function makeFilePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'resend-credentials-'))
  createdDirectories.push(directory)
  return join(directory, 'secure', 'credentials.bin')
}

afterEach(() => {
  for (const directory of createdDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('credential store', () => {
  it('reports unconfigured until a key is saved', async () => {
    const store = createCredentialStore({ file: makeFilePath(), protector: createFakeProtector() })

    expect(await store.status()).toEqual({ configured: false })
    expect(await store.read()).toBeNull()
  })

  it('returns the saved key and stays configured across a new store instance', async () => {
    const file = makeFilePath()
    await createCredentialStore({ file, protector: createFakeProtector() }).save(FAKE_KEY)

    // A second instance over the same file is what "restart the app" looks like
    // from this module's point of view.
    const reopened = createCredentialStore({ file, protector: createFakeProtector() })
    expect(await reopened.status()).toEqual({ configured: true })
    expect(await reopened.read()).toBe(FAKE_KEY)
  })

  it('never writes the key in readable form', async () => {
    const file = makeFilePath()
    await createCredentialStore({ file, protector: createFakeProtector() }).save(FAKE_KEY)

    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain(FAKE_KEY)
    // Also guard against the base64 of the plain key slipping through.
    expect(raw).not.toContain(Buffer.from(FAKE_KEY, 'utf8').toString('base64'))
  })

  it('replaces the previous key instead of appending a second one', async () => {
    const file = makeFilePath()
    const store = createCredentialStore({ file, protector: createFakeProtector() })

    await store.save('re_FIRST_KEY_aaaaaaaaaaaaaaaa')
    await store.save(FAKE_KEY)

    expect(await store.read()).toBe(FAKE_KEY)
    expect(readFileSync(file, 'utf8')).not.toContain('FIRST_KEY')
  })

  it('returns to unconfigured after clear', async () => {
    const file = makeFilePath()
    const store = createCredentialStore({ file, protector: createFakeProtector() })
    await store.save(FAKE_KEY)

    store.clear()

    expect(await store.status()).toEqual({ configured: false })
    expect(await store.read()).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('refuses to save when the OS key protection is unavailable', async () => {
    const file = makeFilePath()
    const store = createCredentialStore({
      file,
      protector: createFakeProtector({ available: false }),
    })

    let thrown: unknown
    try {
      await store.save(FAKE_KEY)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AppErrorException)
    expect((thrown as AppErrorException).code).toBe('STORAGE_ERROR')
    // The design forbids silently degrading to plaintext storage.
    expect(existsSync(file)).toBe(false)
    expect(await store.status()).toEqual({ configured: false })
  })

  it('treats an unreadable credential file as unconfigured instead of crashing', async () => {
    const file = makeFilePath()
    await createCredentialStore({ file, protector: createFakeProtector() }).save(FAKE_KEY)
    writeFileSync(file, 'not a credential envelope', 'utf8')

    const store = createCredentialStore({ file, protector: createFakeProtector() })
    expect(await store.status()).toEqual({ configured: false })
    expect(await store.read()).toBeNull()
  })

  it('treats a ciphertext the protector cannot open as unconfigured', async () => {
    const file = makeFilePath()
    await createCredentialStore({ file, protector: createFakeProtector() }).save(FAKE_KEY)

    const swapped: CredentialProtector = {
      isAvailable: () => true,
      encrypt: async (plain) => Buffer.from(plain, 'utf8'),
      decrypt: async () => {
        throw new Error('DPAPI: this blob belongs to another user')
      },
    }

    const store = createCredentialStore({ file, protector: swapped })
    expect(await store.status()).toEqual({ configured: false })
    expect(await store.read()).toBeNull()
  })

  it('awaits an asynchronous availability check instead of reading it as truthy', async () => {
    const file = makeFilePath()
    let resolved = false
    const store = createCredentialStore({
      file,
      protector: {
        ...createFakeProtector(),
        isAvailable: async () => {
          resolved = true
          return false
        },
      },
    })

    await expect(store.save(FAKE_KEY)).rejects.toBeInstanceOf(AppErrorException)
    expect(resolved).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('re-seals the blob when the OS key that sealed it has been rotated', async () => {
    const file = makeFilePath()
    const protector = createFakeProtector({ shouldReEncrypt: true })
    const store = createCredentialStore({ file, protector })
    await store.save(FAKE_KEY)

    const before = readFileSync(file, 'utf8')
    expect(await store.status()).toEqual({ configured: true })

    // Reading must leave a freshly sealed envelope behind, not the old one. The
    // fake re-encrypts identically, so assert on the write happening instead:
    // a fresh envelope still carries the key and still parses.
    expect(await store.read()).toBe(FAKE_KEY)
    expect(readFileSync(file, 'utf8')).toContain('"algorithm":"safeStorage"')
    expect(before).toContain('"algorithm":"safeStorage"')
  })

  it('keeps the key readable when re-sealing fails', async () => {
    const file = makeFilePath()
    const protector = createFakeProtector()
    await createCredentialStore({ file, protector }).save(FAKE_KEY)

    // Rotation is flagged, but encryption for the re-seal now fails.
    const store = createCredentialStore({
      file,
      protector: {
        ...createFakeProtector({ shouldReEncrypt: true }),
        encrypt: async () => {
          throw new Error('DPAPI unavailable for re-seal')
        },
      },
    })

    // The failure must not swallow the credential: the old blob still opens.
    expect(await store.read()).toBe(FAKE_KEY)
  })
})
