import type { CredentialProtector, DecryptedCredential } from '../../src/main/credentials'

/**
 * Shared fake for the credential tests.
 *
 * A reversible XOR stands in for DPAPI: deterministic, no platform support
 * needed, and — importantly — its ciphertext shares no byte run with the
 * plaintext, so the "never written in readable form" assertions mean something.
 *
 * `xorByte` lets a test tell its own fixture apart, and `shouldReEncrypt`
 * simulates a rotated OS key.
 */
export interface FakeProtector extends CredentialProtector {
  /** How many times a blob was opened, so re-seal behaviour is observable. */
  decryptCalls(): number
  /** Flip the rotation flag mid-test, as an OS key rotation would. */
  setShouldReEncrypt(value: boolean): void
  /** Simulate the platform key store going away. */
  setAvailable(value: boolean): void
}

export interface FakeProtectorOptions {
  available?: boolean
  xorByte?: number
  shouldReEncrypt?: boolean
}

export function createFakeProtector(options: FakeProtectorOptions = {}): FakeProtector {
  const xorByte = options.xorByte ?? 0x5a
  let available = options.available ?? true
  let shouldReEncrypt = options.shouldReEncrypt ?? false
  let decrypts = 0

  const scramble = (bytes: Buffer): Buffer =>
    Buffer.from([...bytes].map((byte) => byte ^ xorByte))

  return {
    isAvailable: () => available,
    encrypt: async (plaintext: string) => scramble(Buffer.from(plaintext, 'utf8')),
    decrypt: async (payload: Buffer): Promise<DecryptedCredential> => {
      decrypts += 1
      return { plaintext: scramble(payload).toString('utf8'), shouldReEncrypt }
    },
    decryptCalls: () => decrypts,
    setShouldReEncrypt(value: boolean) {
      shouldReEncrypt = value
    },
    setAvailable(value: boolean) {
      available = value
    },
  }
}
