import { existsSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createCredentialStore } from '../../src/main/credentials'
import { createFakeProtector } from './fake-protector'
import { makeTemporaryCredentialFile } from './temporary-credential-file'

/**
 * A failed write must not leave a sealed `.tmp` behind.
 *
 * The write path is write-then-rename, so the interesting failure is the one
 * that happens *after* the ciphertext landed: a locked target or full disk makes
 * `renameSync` throw while the temporary envelope already exists. Retrying the
 * save then accumulates `.tmp` copies of the credential in `userData`.
 *
 * The rename is mocked because reproducing the real Windows sharing violation
 * deterministically would require another process holding a handle.
 */
const mocks = vi.hoisted(() => ({ renameSync: vi.fn() }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => mocks.renameSync(...args),
  }
})

const KEY = 're_TEST_KEY_TEMP_CLEANUP_0001'

beforeEach(() => {
  mocks.renameSync.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('credential write failure', () => {
  it('removes the temporary envelope when the rename fails', async () => {
    const file = makeTemporaryCredentialFile()
    const store = createCredentialStore({ file, protector: createFakeProtector() })
    mocks.renameSync.mockImplementation(() => {
      const error = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    })

    await expect(store.save(KEY)).rejects.toBeInstanceOf(AppErrorException)

    const directory = dirname(file)
    expect(existsSync(file)).toBe(false)
    const leftovers = existsSync(directory) ? readdirSync(directory) : []
    expect(leftovers).toEqual([])
    // The failure is about the filesystem, not the key; nothing may leak.
    expect(leftovers.join('')).not.toContain(KEY)
  })

  it('reports the original filesystem failure as STORAGE_ERROR', async () => {
    const file = makeTemporaryCredentialFile()
    const store = createCredentialStore({ file, protector: createFakeProtector() })
    mocks.renameSync.mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })

    let thrown: unknown
    try {
      await store.save(KEY)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AppErrorException)
    expect((thrown as AppErrorException).code).toBe('STORAGE_ERROR')
    expect((thrown as AppErrorException).message).toContain('ENOSPC')
  })
})
