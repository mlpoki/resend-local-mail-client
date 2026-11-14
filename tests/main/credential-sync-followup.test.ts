import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../src/shared/errors'
import { createCredentialHandlers } from '../../src/main/ipc/credential'
import type { CredentialStore } from '../../src/main/credentials'
import type { ApiKeyProbe } from '../../src/main/resend/api-key-probe'

/**
 * The follow-up a saved key triggers.
 *
 * B-13's acceptance includes "启动时立即跑一轮", but the launch pass and the *first
 * key* are different moments: on a fresh install the launch pass runs before any key
 * exists and fails with `AUTH_INVALID`. Without a run after `credential.set`, the
 * first mail a new user ever receives waits a whole `pollVisibleSeconds` — which
 * breaks §9's "30 秒内都出现" on the only run that is guaranteed to be their first.
 *
 * The other half is equally important: this hook must never turn a successful key
 * save into a visible error. It is a follow-up, and a sync that cannot start yet is
 * not a reason to tell the user their key did not work.
 */

function store(overrides: Partial<CredentialStore> = {}): CredentialStore {
  return {
    status: vi.fn(async () => ({ configured: false })),
    read: vi.fn(async () => null),
    save: vi.fn(async () => {}),
    clear: vi.fn(() => {}),
    ...overrides,
  } as unknown as CredentialStore
}

function probe(behaviour: 'ok' | 'reject' = 'ok'): ApiKeyProbe {
  return {
    verify: vi.fn(async () => {
      if (behaviour === 'reject') {
        throw new AppErrorException('AUTH_INVALID', 'API key is invalid')
      }
    }),
  }
}

describe('credential.set · follow-up sync', () => {
  it('asks for a sync once the key is stored', async () => {
    const onChange = vi.fn()
    const handlers = createCredentialHandlers({ store: store(), probe: probe(), onCredentialChanged: onChange })

    // `credential.set` is async (it verifies first), so the follow-up lands after the
    // promise settles — asserting synchronously would read an empty spy.
    await (handlers['credential.set'] as (input: unknown) => Promise<unknown>)({
      apiKey: 're_TEST',
    })

    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a sync when the key was rejected', async () => {
    // A rejected key never reached the store, so there is nothing new to sync with.
    const onChange = vi.fn()
    const handlers = createCredentialHandlers({
      store: store(),
      probe: probe('reject'),
      onCredentialChanged: onChange,
    })

    await expect(
      (handlers['credential.set'] as (input: unknown) => Promise<unknown>)({ apiKey: 're_BAD' }),
    ).rejects.toMatchObject({ code: 'AUTH_INVALID' })

    expect(onChange).not.toHaveBeenCalled()
  })

  it('asks for a sync after a clear, so the state stops claiming success', () => {
    // Otherwise the bar would keep showing the last success from a key that is gone.
    const onChange = vi.fn()
    const handlers = createCredentialHandlers({ store: store(), probe: probe(), onCredentialChanged: onChange })

    void (handlers['credential.clear'] as () => unknown)()

    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('still reports a successful save when the follow-up sync throws', async () => {
    // The hook is a follow-up: a sync that cannot start is not a failed save.
    const handlers = createCredentialHandlers({
      store: store(),
      probe: probe(),
      onCredentialChanged: () => {
        throw new Error('sync exploded')
      },
    })

    await expect(
      (handlers['credential.set'] as (input: unknown) => Promise<unknown>)({
        apiKey: 're_TEST',
      }),
    ).resolves.toEqual({ verified: true })
  })

  it('works without the hook at all', async () => {
    // Existing callers (the credential tests, the IPC contract tests) must not have
    // to know about it.
    const handlers = createCredentialHandlers({ store: store(), probe: probe() })

    await expect(
      (handlers['credential.set'] as (input: unknown) => Promise<unknown>)({ apiKey: 're_TEST' }),
    ).resolves.toEqual({ verified: true })
  })
})
