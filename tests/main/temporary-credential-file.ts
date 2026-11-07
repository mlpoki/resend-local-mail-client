import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'

/**
 * Temporary credential file paths for the `main` tests.
 *
 * Every test gets its own directory, removed afterwards, so a credential test
 * can never touch the real `userData` tree.
 */
const directories: string[] = []

export function makeTemporaryCredentialFile(prefix = 'resend-credential-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  directories.push(directory)
  return join(directory, 'credentials', 'api-key.json')
}

/** Removes every directory this helper created. */
export function cleanupCredentialFiles(): void {
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
}

// Each test file registers this once instead of copying the teardown.
afterEach(cleanupCredentialFiles)
