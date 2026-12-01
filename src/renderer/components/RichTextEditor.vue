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
        class="link-input"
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
  border: 1px solid #d8dfeb;
  border-radius: 8px;
  background: #ffffff;
  overflow: hidden;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid #e6ebf4;
  background: #f8faff;
}

.tool-btn {
  padding: 4px 9px;
  border: 1px solid #d8dfeb;
  border-radius: 5px;
  background: #ffffff;
  color: #1d2330;
  font-size: 12px;
  cursor: pointer;
}

.tool-btn[data-active='true'] {
  border-color: #3c6bd4;
  background: #4c7ce0;
  color: #ffffff;
}

.link-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid #e6ebf4;
  background: #fbfcfe;
}

.link-input {
  flex: 1 1 220px;
  padding: 4px 8px;
  border: 1px solid #d8dfeb;
  border-radius: 5px;
  font-size: 12px;
}

.link-error {
  flex-basis: 100%;
  color: #9e2a2b;
  font-size: 12px;
}

:deep(.tiptap-surface) {
  min-height: 220px;
  padding: 12px 14px;
  outline: none;
  font-size: 14px;
  line-height: 1.6;
  color: #1d2330;
}

:deep(.tiptap-surface p) {
  margin: 0 0 10px;
}

:deep(.tiptap-surface blockquote) {
  margin: 8px 0;
  padding-left: 12px;
  border-left: 3px solid #c8d6f0;
  color: #46546d;
}

:deep(.tiptap-surface pre) {
  padding: 10px 12px;
  border-radius: 6px;
  background: #f4f6fa;
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  font-size: 12px;
}
</style>
