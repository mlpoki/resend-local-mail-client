<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import Link from '@tiptap/extension-link'
import StarterKit from '@tiptap/starter-kit'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { plainTextToHtml } from '../lib/compose-body'
import { hasSafeLinkScheme } from '../lib/link-scheme'

const props = defineProps<{
  modelValue: string
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', value: string): void
}>()

const linkFormOpen = ref(false)
const linkUrl = ref('')
const linkError = ref<string | null>(null)

const editor = useEditor({
  content: props.modelValue,
  extensions: [
    StarterKit.configure({
      link: false,
    }),
    Link.configure({
      openOnClick: false,
      autolink: true,
      protocols: ['http', 'https', 'mailto'],
    }),
  ],
  editorProps: {
    attributes: {
      class: 'tiptap-surface',
      'data-testid': 'compose-editor-content',
    },
    handlePaste(view, event) {
      const clipboard = event.clipboardData
      if (!clipboard) return false

      event.preventDefault()
      let plain = clipboard.getData('text/plain')
      if (plain.length === 0) {
        const html = clipboard.getData('text/html')
        if (html.length > 0) {
          const parsed = new DOMParser().parseFromString(html, 'text/html')
          plain = parsed.body.textContent ?? ''
        }
      }

      const normalized = plain.replaceAll('\r\n', '\n')
      if (normalized.length === 0) return true

      if (normalized.includes('\n') && editor.value) {
        editor.value.commands.insertContent(plainTextToHtml(normalized))
      } else {
        view.dispatch(view.state.tr.insertText(normalized))
      }
      return true
    },
  },
  onUpdate: ({ editor: instance }) => {
    emit('update:modelValue', instance.getHTML())
  },
})

watch(
  () => props.modelValue,
  (next) => {
    const instance = editor.value
    if (!instance) return
    if (instance.getHTML() !== next) {
      instance.commands.setContent(next, { emitUpdate: false })
    }
  },
)

onBeforeUnmount(() => {
  editor.value?.destroy()
})

function openLinkForm(): void {
  const instance = editor.value
  if (!instance) return
  const currentHref = (instance.getAttributes('link') as { href?: string }).href ?? ''
  linkUrl.value = currentHref
  linkError.value = null
  linkFormOpen.value = !linkFormOpen.value
}

function applyLink(): void {
  const instance = editor.value
  if (!instance) return
  const trimmed = linkUrl.value.trim()
  if (trimmed.length === 0) {
    instance.chain().focus().unsetLink().run()
    linkFormOpen.value = false
    linkError.value = null
    return
  }
  if (!hasSafeLinkScheme(trimmed)) {
    linkError.value = '只允许 http://、https:// 或 mailto: 链接。'
    return
  }
  instance.chain().focus().extendMarkRange('link').setLink({ href: trimmed }).run()
  linkFormOpen.value = false
  linkError.value = null
}

function unsetLink(): void {
  const instance = editor.value
  if (!instance) return
  instance.chain().focus().unsetLink().run()
  linkUrl.value = ''
  linkError.value = null
  linkFormOpen.value = false
}
</script>

<template>
  <div class="editor-shell" data-testid="compose-editor">
    <div class="toolbar" role="toolbar" aria-label="正文格式">
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('heading', { level: 2 }) ?? false"
        data-testid="editor-btn-heading"
        @click="editor?.chain().focus().toggleHeading({ level: 2 }).run()"
      >
        标题
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('bold') ?? false"
        data-testid="editor-btn-bold"
        @click="editor?.chain().focus().toggleBold().run()"
      >
        加粗
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('italic') ?? false"
        data-testid="editor-btn-italic"
        @click="editor?.chain().focus().toggleItalic().run()"
      >
        斜体
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('blockquote') ?? false"
        data-testid="editor-btn-blockquote"
        @click="editor?.chain().focus().toggleBlockquote().run()"
      >
        引用
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('bulletList') ?? false"
        data-testid="editor-btn-bullet-list"
        @click="editor?.chain().focus().toggleBulletList().run()"
      >
        无序列表
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('orderedList') ?? false"
        data-testid="editor-btn-ordered-list"
        @click="editor?.chain().focus().toggleOrderedList().run()"
      >
        有序列表
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('codeBlock') ?? false"
        data-testid="editor-btn-code-block"
        @click="editor?.chain().focus().toggleCodeBlock().run()"
      >
        代码块
      </button>
      <button
        type="button"
        class="tool-btn"
        :data-active="editor?.isActive('link') ?? false"
        data-testid="editor-btn-link"
        @click="openLinkForm"
      >
        链接
      </button>
    </div>

    <div v-if="linkFormOpen" class="link-bar" data-testid="editor-link-bar">
      <input
        v-model="linkUrl"
        type="url"
        class="link-input m3-input"
        placeholder="https://example.com"
        data-testid="editor-link-input"
        @keydown.enter.prevent="applyLink"
      />
      <button type="button" class="tool-btn" data-testid="editor-link-apply" @click="applyLink">
        应用
      </button>
      <button type="button" class="tool-btn" data-testid="editor-link-unset" @click="unsetLink">
        移除链接
      </button>
      <span v-if="linkError !== null" class="link-error" data-testid="editor-link-error">
        {{ linkError }}
      </span>
    </div>

    <EditorContent v-if="editor" :editor="editor" />
  </div>
</template>

<style scoped>
.editor-shell {
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container-low);
}
.editor-shell:focus-within { box-shadow: 0 0 0 1px var(--md-hairline); }

.toolbar, .link-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 8px 10px; }
.toolbar { border-bottom: 1px solid var(--md-hairline); }
.link-bar { gap: 6px; background: var(--md-surface-container); }

.tool-btn {
  min-height: 32px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 13px;
  cursor: pointer;
}
.tool-btn:hover { background: var(--md-surface-container-high); }
.tool-btn[data-active='true'] { background: var(--md-editor-selected); color: var(--md-text-primary); }

.link-input { flex: 1 1 220px; font: 13px var(--font-mono); }
.link-error { flex-basis: 100%; color: var(--md-danger-text); font-size: 12px; }

:deep(.tiptap-surface) {
  min-height: 240px;
  padding: 20px 24px;
  border-radius: var(--md-radius-input);
  font-size: 15px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
:deep(.tiptap-surface:focus) { outline: none; box-shadow: inset 0 0 0 2px var(--md-primary); }
:deep(.tiptap-surface p) { margin: 0 0 10px; }
:deep(.tiptap-surface blockquote) {
  margin: 8px 0;
  padding-left: 12px;
  border-left: 3px solid var(--md-primary);
  color: var(--md-text-secondary);
}
:deep(.tiptap-surface pre) {
  padding: 10px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container-high);
  font-size: 13px;
  white-space: pre-wrap;
}
</style>
