// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { serializeComposeBody } from '../lib/compose-body'
import RichTextEditor from './RichTextEditor.vue'

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function createPasteEvent(data: Record<string, string>): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      getData: (mime: string) => data[mime] ?? '',
    },
  })
  return event
}

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  document.body.innerHTML = ''
})

async function mountEditor(initial = '') {
  const model = ref(initial)
  const root = document.createElement('div')
  document.body.appendChild(root)

  const app = createApp({
    render: () =>
      h(RichTextEditor, {
        modelValue: model.value,
        'onUpdate:modelValue': (val: string) => {
          model.value = val
        },
      }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })

  await flush()

  return {
    root,
    model,
    query: <T extends HTMLElement = HTMLElement>(testid: string) =>
      root.querySelector<T>(`[data-testid="${testid}"]`),
  }
}

describe('RichTextEditor.vue (C-06)', () => {
  it('strips rich HTML on paste, converts multi-line plain text into paragraphs, and keeps serialized HTML/text consistent', async () => {
    const view = await mountEditor()
    const surface = view.query('compose-editor-content')
    expect(surface).not.toBeNull()

    const paste = createPasteEvent({
      'text/html': '<h1 style="color:red" onclick="alert(1)">Dirty</h1><script>alert(1)</script>',
      'text/plain': 'First line\nSecond line\n\nSecond paragraph',
    })
    surface!.dispatchEvent(paste)
    await flush()

    expect(paste.defaultPrevented).toBe(true)
    expect(view.model.value).not.toContain('style=')
    expect(view.model.value).not.toContain('<script')

    const serialized = serializeComposeBody(view.model.value)
    expect(serialized.text).toBe('First line\nSecond line\n\nSecond paragraph')
    expect(serialized.html).toContain('First line')
    expect(serialized.html).toContain('Second paragraph')
  })

  it('extracts plain text when clipboard only has text/html (no text/plain)', async () => {
    const view = await mountEditor()
    const surface = view.query('compose-editor-content')!

    const paste = createPasteEvent({
      'text/html': '<div style="font-size:32px"><b onclick="evil()">Clean</b> <i>Paste</i></div>',
    })
    surface.dispatchEvent(paste)
    await flush()

    expect(paste.defaultPrevented).toBe(true)
    expect(view.model.value).not.toContain('style=')
    expect(view.model.value).not.toContain('onclick')
    expect(view.model.value).toContain('Clean Paste')
  })

  it('validates link schemes in the toolbar link form and accepts safe URLs', async () => {
    const view = await mountEditor('<p>Click here</p>')

    view.query<HTMLButtonElement>('editor-btn-link')?.click()
    await flush()

    const linkInput = view.query<HTMLInputElement>('editor-link-input')!
    linkInput.value = 'javascript:alert(1)'
    linkInput.dispatchEvent(new Event('input'))
    await flush()

    view.query<HTMLButtonElement>('editor-link-apply')?.click()
    await flush()

    expect(view.query('editor-link-error')?.textContent).toContain('http://')
    expect(view.query('editor-link-bar')).not.toBeNull()
    expect(view.model.value).not.toContain('javascript:')

    linkInput.value = 'https://example.com/safe'
    linkInput.dispatchEvent(new Event('input'))
    await flush()

    view.query<HTMLButtonElement>('editor-link-apply')?.click()
    await flush()

    expect(view.query('editor-link-error')).toBeNull()
    expect(view.query('editor-link-bar')).toBeNull()
  })
})
