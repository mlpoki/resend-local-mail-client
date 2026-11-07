import { describe, expect, it, vi } from 'vitest'
import { createSafeStorageProtector, type SafeStorageLike } from '../../src/main/credentials'

/**
 * The adapter exists to force the *async* safeStorage API.
 *
 * This is not a style preference: on Windows the async encryptor is what
 * initialises Chromium's `os_crypt` key and persists it to `Local State`.
 * Measured 2026-11-07 — a blob written through the synchronous API could not be
 * decrypted after the process was force-killed, so a crash would silently
 * discard the user's credential. These assertions keep a future refactor from
 * quietly going back to the sync calls.
 */
function fakeSafeStorage(): SafeStorageLike & {
  calls: string[]
  available: boolean
} {
  const state = {
    calls: [] as string[],
    available: true,
    isAsyncEncryptionAvailable: async () => {
      state.calls.push('isAsyncEncryptionAvailable')
      return state.available
    },
    encryptStringAsync: async (plain: string) => {
      state.calls.push('encryptStringAsync')
      return Buffer.from(`enc:${plain}`, 'utf8')
    },
    decryptStringAsync: async (payload: Buffer) => {
      state.calls.push('decryptStringAsync')
      return { result: payload.toString('utf8').replace(/^enc:/, ''), shouldReEncrypt: false }
    },
  }
  return state
}

describe('safeStorage adapter', () => {
  it('drives the async API for every operation', async () => {
    const safeStorage = fakeSafeStorage()
    const protector = createSafeStorageProtector(safeStorage)

    expect(await protector.isAvailable()).toBe(true)
    const blob = await protector.encrypt('re_TEST')
    expect(await protector.decrypt(blob)).toBe('re_TEST')

    expect(safeStorage.calls).toEqual([
      'isAsyncEncryptionAvailable',
      'encryptStringAsync',
      'decryptStringAsync',
    ])
  })

  it('reports unavailable instead of throwing when the platform refuses', async () => {
    const safeStorage = fakeSafeStorage()
    safeStorage.available = false
    expect(await createSafeStorageProtector(safeStorage).isAvailable()).toBe(false)
  })

  it('turns a throwing availability probe into a plain false', async () => {
    const protector = createSafeStorageProtector({
      ...fakeSafeStorage(),
      isAsyncEncryptionAvailable: async () => {
        throw new Error('keyring locked')
      },
    })
    expect(await protector.isAvailable()).toBe(false)
  })

  it('propagates a decrypt failure so the store can treat it as unconfigured', async () => {
    const protector = createSafeStorageProtector({
      ...fakeSafeStorage(),
      decryptStringAsync: async () => {
        throw new Error('Error while decrypting the ciphertext')
      },
    })

    await expect(protector.decrypt(Buffer.from('whatever'))).rejects.toThrow(/decrypting/)
  })

  it('never calls the deprecated synchronous API', async () => {
    const syncEncrypt = vi.fn()
    const syncDecrypt = vi.fn()
    const protector = createSafeStorageProtector({
      ...fakeSafeStorage(),
      // Present on the real object; the adapter must not reach for them.
      encryptString: syncEncrypt,
      decryptString: syncDecrypt,
    } as unknown as SafeStorageLike)

    const blob = await protector.encrypt('re_TEST')
    await protector.decrypt(blob)

    expect(syncEncrypt).not.toHaveBeenCalled()
    expect(syncDecrypt).not.toHaveBeenCalled()
  })
})
