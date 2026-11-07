import { beforeEach, describe, expect, it } from 'vitest'
import { resetRuntimeAlert, useRuntimeAlert } from '../../src/renderer/stores/runtime-alert'

/**
 * The banner exists for A-11's "运行期 Key 失效显示横幅": the Key was accepted
 * once, then revoked. Only causes the user can act on deserve a banner, and one
 * cause at a time is enough.
 */
beforeEach(() => {
  resetRuntimeAlert()
})

describe('runtime alert', () => {
  it('raises a banner for a rejected credential', () => {
    const { alert, raise } = useRuntimeAlert()
    raise('AUTH_INVALID', 'API key is invalid')
    expect(alert.value).toMatchObject({ code: 'AUTH_INVALID' })
  })

  it('raises a banner for insufficient permissions', () => {
    const { alert, raise } = useRuntimeAlert()
    raise('AUTH_PERMISSION_DENIED', 'restricted key')
    expect(alert.value).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' })
  })

  it('does not raise a banner for transient or unrelated failures', () => {
    const { alert, raise } = useRuntimeAlert()
    raise('NETWORK_ERROR', 'offline')
    raise('RATE_LIMITED', 'slow down')
    raise('INVALID_ARGUMENT', 'bad input')
    expect(alert.value).toBeNull()
  })

  it('keeps the first cause instead of overwriting it with repeats', () => {
    const { alert, raise } = useRuntimeAlert()
    raise('AUTH_INVALID', 'first')
    raise('AUTH_INVALID', 'second')
    expect(alert.value?.message).toBe('first')
  })

  it('can be dismissed', () => {
    const { alert, raise, dismiss } = useRuntimeAlert()
    raise('AUTH_INVALID', 'gone')
    dismiss()
    expect(alert.value).toBeNull()
  })
})
