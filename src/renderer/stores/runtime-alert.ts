import { ref } from 'vue'
import type { AppErrorCode } from '../../shared/errors'

/**
 * The runtime alert shown above the shell when a credential stops working.
 *
 * A-11 requires "运行期 Key 失效显示横幅": a Key that was accepted on day one
 * can be revoked later, and every later call then fails with `AUTH_INVALID`.
 * The banner names the cause and points at the fix rather than repeating the
 * error at each call site.
 *
 * Renderer-wide and deliberately tiny: one alert at a time, because the shell
 * has one place to show it.
 */
export interface RuntimeAlert {
  code: AppErrorCode
  message: string
}

const alert = ref<RuntimeAlert | null>(null)

/** Codes that mean "something the user must fix", worth a banner. */
const BANNER_CODES: readonly AppErrorCode[] = ['AUTH_INVALID', 'AUTH_PERMISSION_DENIED']

export function useRuntimeAlert() {
  /** Raised by any call site that sees a matching failure. */
  function raise(code: AppErrorCode, message: string): void {
    if (!BANNER_CODES.includes(code)) return
    // Keep the first cause: later failures are usually the same one repeating.
    if (alert.value === null) alert.value = { code, message }
  }

  function dismiss(): void {
    alert.value = null
  }

  return { alert, raise, dismiss }
}

/**
 * Drops any raised banner.
 *
 * The alert is module-level (one shell, one banner), so a test that asserts on a
 * clean slate needs a way to start from one.
 */
export function resetRuntimeAlert(): void {
  alert.value = null
}
