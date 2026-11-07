import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createCredentialStore } from '../../src/main/credentials'
import { createCredentialHandlers, type ApiKeyProbe } from '../../src/main/ipc/credential'
import { createIpcRouter } from '../../src/main/ipc/registry'
import type { AuditEntry, AuditWriter } from '../../src/main/core/audit'
import { createFakeProtector } from './fake-protector'
import { makeTemporaryCredentialFile } from './temporary-credential-file'

/**
 * `docs/v1-scope.md` §7.9: every write lands in `audit_logs`. For credentials
 * that means set and clear each leave a row, and a rejected key leaves a
 * `failed` row — without ever recording the key itself.
 */
function recordingAudit(): { writer: AuditWriter; entries: AuditEntry[] } {
  const entries: AuditEntry[] = []
  return { writer: { record: (entry) => entries.push(entry) }, entries }
}

function probe(outcome: 'ok' | 'AUTH_INVALID' = 'ok'): ApiKeyProbe {
  return {
    verify: async () => {
      if (outcome !== 'ok') throw new AppErrorException(outcome, 'rejected')
    },
  }
}

function harness(outcome: 'ok' | 'AUTH_INVALID' = 'ok') {
  const { writer, entries } = recordingAudit()
  const store = createCredentialStore({
    file: makeTemporaryCredentialFile(),
    protector: createFakeProtector(),
  })
  const route = createIpcRouter(
    createCredentialHandlers({ store, probe: probe(outcome), audit: writer }),
  )
  return { route, entries, store }
}

describe('credential audit trail', () => {
  it('records a successful set without recording the key', async () => {
    const { route, entries } = harness()

    await route('credential.set', { apiKey: 're_AUDIT_TEST_KEY_000000' })

    expect(entries).toEqual([{ action: 'credential.set', actor: 'user', result: 'ok' }])
    expect(JSON.stringify(entries)).not.toContain('re_AUDIT_TEST_KEY_000000')
  })

  it('records a rejected set as failed', async () => {
    const { route, entries } = harness('AUTH_INVALID')

    await route('credential.set', { apiKey: 're_AUDIT_TEST_KEY_000000' })

    expect(entries).toEqual([{ action: 'credential.set', actor: 'user', result: 'failed' }])
  })

  it('records a clear', async () => {
    const { route, entries } = harness()

    await route('credential.clear')

    expect(entries).toEqual([{ action: 'credential.clear', actor: 'user', result: 'ok' }])
  })

  it('records a failed clear, not just the successful one', async () => {
    // §7.9 covers every write attempt. A locked or permission-denied removal
    // used to leave no row at all because the handler audited after the call.
    const { writer, entries } = recordingAudit()
    const store = {
      status: async () => ({ configured: true }),
      read: async () => null,
      save: async () => {},
      clear: () => {
        throw new AppErrorException('STORAGE_ERROR', 'credential file is locked')
      },
    }
    const route = createIpcRouter(createCredentialHandlers({ store, probe: probe(), audit: writer }))

    const result = await route('credential.clear')

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('STORAGE_ERROR')
    expect(entries).toEqual([{ action: 'credential.clear', actor: 'user', result: 'failed' }])
  })

  it('still stores the key when the audit write fails', async () => {
    const store = createCredentialStore({
      file: makeTemporaryCredentialFile(),
      protector: createFakeProtector(),
    })
    const warnings: string[] = []
    const route = createIpcRouter(
      createCredentialHandlers({
        store,
        probe: probe(),
        audit: {
          record: () => {
            throw new Error('database is locked')
          },
        },
        logger: {
          directory: '',
          info: () => {},
          warn: (fields) => warnings.push(fields.message ?? ''),
          error: () => {},
          child: () => {
            throw new Error('unused')
          },
        },
      }),
    )

    const result = await route('credential.set', { apiKey: 're_AUDIT_TEST_KEY_000000' })

    // The user asked for the key to be stored; an audit failure must not undo it.
    expect(result.ok).toBe(true)
    expect(await store.status()).toEqual({ configured: true })
    expect(warnings.join(' ')).toContain('database is locked')
  })

  it('never writes the key into the audit row target', async () => {
    const writer = vi.fn()
    const store = createCredentialStore({
      file: makeTemporaryCredentialFile(),
      protector: createFakeProtector(),
    })
    const route = createIpcRouter(
      createCredentialHandlers({ store, probe: probe(), audit: { record: writer } }),
    )

    await route('credential.set', { apiKey: 're_AUDIT_TEST_KEY_000000' })

    const serialized = JSON.stringify(writer.mock.calls)
    expect(serialized).not.toContain('re_AUDIT_TEST_KEY_000000')
    expect(serialized).toContain('credential.set')
  })
})
