import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { AppErrorException } from '../shared/errors'

/**
 * API key storage for the main process.
 *
 * `docs/v1-scope.md` §7.1: the key lives in main-process memory and in OS
 * key protection, nowhere else. This module therefore has two jobs — keep the
 * ciphertext on disk, and refuse to operate at all when the OS protector is
 * unavailable (`Resend Local Mail Client 技术设计案.md` §3.2 forbids silently
 * degrading to plaintext).
 *
 * It deliberately does not import `electron`: the caller injects a
 * {@link CredentialProtector}, which keeps this module unit-testable and keeps
 * the Electron API surface in `index.ts`.
 *
 * Everything is async because the protector is. That is not cosmetic: on
 * Windows, Chromium's `os_crypt` key is only persisted to `Local State` when the
 * async encryptor is initialised (see {@link SafeStorageLike}), so the async API
 * is what makes a stored key survive a hard kill. Measured 2026-11-07: a blob
 * written through the synchronous API before `Local State` existed on disk could
 * not be decrypted after the process was force-killed, while the same flow
 * through `encryptStringAsync` still decrypted after `app.exit()`.
 */

/** Narrow slice of Electron's `safeStorage` that this module needs. */
export interface CredentialProtector {
  /** True when the OS key store is usable on this machine right now. */
  isAvailable(): boolean | Promise<boolean>
  /** Encrypts with OS-level protection (Windows: DPAPI). */
  encrypt(plaintext: string): Promise<Buffer>
  /** Decrypts a payload produced by {@link encrypt} on this machine. */
  decrypt(payload: Buffer): Promise<string>
}

export interface CredentialStatus {
  configured: boolean
}

export interface CredentialStore {
  /** Whether a usable key is on disk. Never reveals the key itself. */
  status(): Promise<CredentialStatus>
  /** The key, or null when nothing usable is stored. */
  read(): Promise<string | null>
  /** Encrypts and replaces whatever was stored before. */
  save(apiKey: string): Promise<void>
  /** Removes the stored key. Idempotent. */
  clear(): void
}

export interface CredentialStoreOptions {
  /** Absolute path of the credential file; its directory is created on demand. */
  file: string
  protector: CredentialProtector
}

/**
 * Envelope written to disk. `algorithm` lets a later version recognise payloads
 * it must not try to open, and `version` covers changes to the envelope itself.
 */
const ENVELOPE_MARKER = 'resend-local-mail/credential'
const ENVELOPE_VERSION = 1
const ENVELOPE_ALGORITHM = 'safeStorage'

interface Envelope {
  marker: string
  version: number
  algorithm: string
  ciphertext: string
}

function unavailable(reason: string): AppErrorException {
  return new AppErrorException('STORAGE_ERROR', reason)
}

/** True when `haystack` carries `needle` in any of the encodings we write. */
function containsSecret(haystack: string, secret: string): boolean {
  if (haystack.includes(secret)) return true
  const asBase64 = Buffer.from(secret, 'utf8').toString('base64')
  return asBase64.length > 0 && haystack.includes(asBase64)
}

function parseEnvelope(raw: string): Envelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const candidate = parsed as Partial<Envelope>
  if (candidate.marker !== ENVELOPE_MARKER) return null
  if (candidate.version !== ENVELOPE_VERSION) return null
  if (candidate.algorithm !== ENVELOPE_ALGORITHM) return null
  if (typeof candidate.ciphertext !== 'string' || candidate.ciphertext.length === 0) return null
  return candidate as Envelope
}

export function createCredentialStore(options: CredentialStoreOptions): CredentialStore {
  const { file, protector } = options

  /**
   * Reads the ciphertext envelope. Every failure mode — missing file, malformed
   * envelope — collapses to null: the caller cannot act on a key it cannot open,
   * and a hard failure would block startup over a file the user can re-enter.
   */
  function readCiphertext(): Buffer | null {
    if (!existsSync(file)) return null
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      return null
    }
    const envelope = parseEnvelope(raw)
    if (envelope === null) return null
    const payload = Buffer.from(envelope.ciphertext, 'base64')
    return payload.length > 0 ? payload : null
  }

  async function read(): Promise<string | null> {
    const payload = readCiphertext()
    if (payload === null) return null
    try {
      const plaintext = await protector.decrypt(payload)
      return plaintext.length > 0 ? plaintext : null
    } catch {
      // Ciphertext bound to another Windows user (implementation spec,
      // unresolved item 4) reads as "not configured" rather than crashing.
      return null
    }
  }

  async function status(): Promise<CredentialStatus> {
    return { configured: (await read()) !== null }
  }

  async function save(apiKey: string): Promise<void> {
    if (!(await protector.isAvailable())) {
      // No plaintext fallback: the whole point of the invariant is that an
      // unprotected copy never exists, even briefly.
      throw unavailable('OS key protection is unavailable, refusing to store the API key')
    }
    if (apiKey.length === 0) {
      throw new AppErrorException('INVALID_ARGUMENT', 'API key must not be empty')
    }

    const ciphertext = await protector.encrypt(apiKey)
    const envelope: Envelope = {
      marker: ENVELOPE_MARKER,
      version: ENVELOPE_VERSION,
      algorithm: ENVELOPE_ALGORITHM,
      ciphertext: ciphertext.toString('base64'),
    }
    const serialized = `${JSON.stringify(envelope)}\n`

    // Guard the invariant at the point where it could break: a protector that
    // hands back the plaintext (or its base64) must not reach the disk.
    if (containsSecret(serialized, apiKey)) {
      throw unavailable('OS key protection returned an unencrypted payload')
    }

    try {
      mkdirSync(dirname(file), { recursive: true })
      // Write-then-rename so a crash mid-write cannot leave a truncated file
      // that would read as "not configured" on the next launch.
      const temporary = `${file}.${randomUUID()}.tmp`
      writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      if (error instanceof AppErrorException) throw error
      throw unavailable(
        `Could not write the credential file: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  function clear(): void {
    try {
      rmSync(file, { force: true })
    } catch (error) {
      throw unavailable(
        `Could not remove the credential file: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  return { status, read, save, clear }
}

/** The Electron `safeStorage` surface this adapter needs, structurally. */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plaintext: string): Promise<Buffer>
  decryptStringAsync(payload: Buffer): Promise<{ result: string; shouldReEncrypt?: boolean }>
}

/**
 * Adapts Electron's `safeStorage` to {@link CredentialProtector}.
 *
 * Uses the async API on purpose. Its first call initialises Chromium's
 * `os_crypt` key and persists it to `Local State`, which is what makes the
 * ciphertext survive a process that is killed instead of quitting cleanly; the
 * deprecated synchronous API writes a blob that cannot be opened if `Local
 * State` had not been flushed yet.
 *
 * On Windows this is DPAPI, so the ciphertext is bound to the current user
 * (implementation spec, unresolved item 4 — not portable across users, and the
 * UI must not promise otherwise).
 */
export function createSafeStorageProtector(safeStorage: SafeStorageLike): CredentialProtector {
  return {
    isAvailable: async () => {
      try {
        return await safeStorage.isAsyncEncryptionAvailable()
      } catch {
        return false
      }
    },
    encrypt: (plaintext) => safeStorage.encryptStringAsync(plaintext),
    decrypt: async (payload) => {
      const decrypted = await safeStorage.decryptStringAsync(payload)
      return decrypted.result
    },
  }
}

/**
 * A stable, non-reversible fingerprint of a configured key, for log lines that
 * want to say "which key" without carrying the key. Not a security primitive:
 * it exists so a support log can correlate rotations.
 */
export function credentialFingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex').slice(0, 12)
}
