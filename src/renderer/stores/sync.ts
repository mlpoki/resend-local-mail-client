import { computed, ref } from 'vue'
import { IpcFailure, callIpc, describeFailure } from '../lib/api'
import { useRuntimeAlert } from './runtime-alert'
import type { SyncStatusReport } from '../../shared/schemas/sync'

/**
 * Sync state for the renderer.
 *
 * One module-level instance, like the credential and domain stores: the inbox bar and
 * the toolbar button must agree on what the last round did, and two copies would let
 * them disagree after a refresh.
 *
 * Three decisions are recorded here rather than in the components:
 *
 *  - **`syncing` is optimistic.** Clicking "立即同步" sets it before the IPC call
 *    returns, so the button shows progress immediately instead of appearing dead for
 *    the length of a network round trip. The next poll replaces it with the truth.
 *  - **A failed read keeps the last good report.** Blanking the bar on a transient
 *    IPC error would make a working app look broken, which is the opposite of what
 *    happened.
 *  - **The report is polled, not pushed.** A push channel would be a new IPC surface
 *    (`sync.status` is the contract), so the bar refreshes on a timer while the
 *    window is visible. It is a *cheap* call: two reads from SQLite.
 */

const report = ref<SyncStatusReport | null>(null)
const reading = ref(false)
const runInFlight = ref(false)
/** The last failure from *this* store's own call, which the report may lag behind. */
const callError = ref<string | null>(null)

/**
 * When the current `syncing` run started, so a short automatic round can be told from a
 * long one.
 *
 * At the shipped 10-second interval a steady-state round takes 1–2 seconds, which means
 * the bar would flash "正在同步…" every ten seconds forever — measured on the real
 * account. That reads as an app that is constantly busy when it is in fact idle between
 * ticks, so a run only shows as progress once it has lasted long enough to be worth
 * reporting.
 */
let syncingSince: number | null = null

/**
 * How long a run must last before it is worth showing as progress.
 *
 * Comfortably above a steady-state round (1–2 s) and below the first pass on a full
 * mailbox (~30 s), so routine ticks stay quiet and a genuinely long first sync still
 * tells the user something is happening.
 */
const PROGRESS_AFTER_MS = 3_000

function bridge(): NonNullable<Window['api']> {
  const api = window.api
  if (!api) throw new Error('IPC bridge is unavailable')
  return api
}

/** Reads the sync report. Keeps the previous value on failure. */
async function refresh(): Promise<void> {
  if (!window.api) return
  reading.value = true
  try {
    const next = await callIpc<SyncStatusReport>(() => bridge().sync.status())
    report.value = suppressBriefProgress(next)
  } catch (failure) {
    // Deliberately no alert here: the sync bar has its own failed state, and the
    // credential banner owns key problems. This is only about *reading* the report.
    callError.value = describeFailure(failure)
  } finally {
    reading.value = false
  }
}

/**
 * Hides a `syncing` state that is too short-lived to be worth showing.
 *
 * The report is read on a timer, so a round that starts and finishes between two reads
 * never appears at all; this covers the round that happens to be in flight *at* a read.
 * When it is suppressed the bar keeps the previous stable state (`ok` / `failed` /
 * `idle`), because that is still the truth about the last *completed* round.
 *
 * A user-initiated run is exempt: it sets `runInFlight`, and clicking "立即同步" should
 * always produce visible feedback.
 */
function suppressBriefProgress(next: SyncStatusReport): SyncStatusReport {
  if (next.state !== 'syncing') {
    syncingSince = null
    return next
  }
  if (runInFlight.value) {
    syncingSince = null
    return next
  }
  if (syncingSince === null) syncingSince = Date.now()
  if (Date.now() - syncingSince < PROGRESS_AFTER_MS) {
    // Not worth reporting yet: present the last completed outcome instead.
    return report.value === null || report.value.state === 'syncing'
      ? { ...next, state: 'idle' }
      : { ...next, state: report.value.state }
  }
  return next
}

/**
 * Runs a sync now.
 *
 * `full` is only ever true when the caller explicitly asks for a compensation scan;
 * the default is the cheap pass, which is what the button means.
 */
async function run(options: { full?: boolean } = {}): Promise<void> {
  if (!window.api || runInFlight.value) return
  runInFlight.value = true
  callError.value = null
  // Optimistic: the button must react to the click, not to the network.
  report.value = report.value === null ? null : { ...report.value, state: 'syncing' }
  try {
    await callIpc<unknown>(() => bridge().sync.run({ full: options.full === true }))
  } catch (failure) {
    callError.value = describeFailure(failure)
    if (failure instanceof IpcFailure) useRuntimeAlert().raise(failure.code, failure.message)
  } finally {
    runInFlight.value = false
    // The report is the truth; re-read it rather than guessing from the error above.
    await refresh()
  }
}

/**
 * Whether anything is happening, from either source.
 *
 * `runInFlight` covers the gap between the click and the main process recording an
 * attempt; `state === 'syncing'` covers an automatic round the user did not start.
 */
const busy = computed(() => runInFlight.value || report.value?.state === 'syncing')

export interface SyncState {
  readonly report: Readonly<typeof report>
  readonly reading: Readonly<typeof reading>
  readonly busy: Readonly<typeof busy>
  readonly callError: Readonly<typeof callError>
  refresh(): Promise<void>
  run(options?: { full?: boolean }): Promise<void>
}

const state: SyncState = {
  report,
  reading,
  busy,
  callError,
  refresh,
  run,
}

export function useSync(): SyncState {
  return state
}

/** Drops all sync state; a test that asserts a clean slate needs this. */
export function resetSyncStore(): void {
  report.value = null
  reading.value = false
  runInFlight.value = false
  callError.value = null
}
