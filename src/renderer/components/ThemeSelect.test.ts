// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import ThemeSelect from './ThemeSelect.vue'

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const OPTIONS = [
  { value: 'off', label: '关闭' },
  { value: 'system', label: '系统提示音' },
  { value: 'custom', label: '自定义音频文件' },
] as const

let cleanup: (() => void) | null = null

afterEach(() => {
  cleanup?.()
  cleanup = null
  document.body.innerHTML = ''
})

async function mountSelect(initial = 'system', disabled = false) {
  const value = ref<string | number>(initial)
  const onChange = vi.fn()
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    render: () =>
      h(ThemeSelect, {
        modelValue: value.value,
        options: OPTIONS,
        disabled,
        testId: 'test-select',
        ariaLabel: '提示音效',
        'onUpdate:modelValue': (next: string | number) => {
          value.value = next
        },
        onChange,
      }),
  })
  app.mount(root)
  await flush()

  cleanup = () => {
    app.unmount()
    root.remove()
  }

  const trigger = root.querySelector('[data-testid="test-select"]') as HTMLButtonElement
  return { root, trigger, value, onChange }
}

describe('ThemeSelect', () => {
  it('renders current label and semantic data-value', async () => {
    const { trigger } = await mountSelect('system')
    expect(trigger.getAttribute('data-value')).toBe('system')
    expect(trigger.getAttribute('role')).toBe('combobox')
    expect(trigger.textContent).toContain('系统提示音')
  })

  it('opens listbox on click, selects option, emits update & change, and closes', async () => {
    const { trigger, value, onChange } = await mountSelect('system')
    trigger.click()
    await flush()

    const listbox = document.body.querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()

    const option = document.body.querySelector('[data-option-value="custom"]') as HTMLButtonElement
    expect(option).not.toBeNull()
    option.click()
    await flush()

    expect(value.value).toBe('custom')
    expect(onChange).toHaveBeenCalledWith('custom')
    expect(trigger.getAttribute('data-value')).toBe('custom')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]:not(.m3-popover-leave-active)')).toBeNull()
  })

  it('supports ArrowDown + Enter and Escape keyboard interactions', async () => {
    const { trigger, value, onChange } = await mountSelect('off')
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    expect(document.body.querySelector('[role="listbox"]:not(.m3-popover-leave-active)')).not.toBeNull()

    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()

    expect(value.value).toBe('system')
    expect(onChange).toHaveBeenCalledWith('system')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]:not(.m3-popover-leave-active)')).toBeNull()

    trigger.click()
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]:not(.m3-popover-leave-active)')).toBeNull()
  })

  it('does not open when disabled', async () => {
    const { trigger } = await mountSelect('system', true)
    expect(trigger.disabled).toBe(true)
    trigger.click()
    await flush()
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })
})
