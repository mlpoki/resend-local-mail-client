<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { sanitizeMailHtml } from '../lib/sanitize'
import {
  createNonce,
  frameDocument,
  isOpenableLink,
  parseFrameMessage,
} from '../lib/frame-document'

/**
 * B-10: the sandboxed body frame.
 *
 * This component is the whole of §7.3–§7.6 in one place, and each of the three things it does is
 * a rule:
 *
 *  1. **`sandbox="allow-scripts"` and no `allow-same-origin`** (§7.3). The two together would
 *     cancel the sandbox entirely; there is no prop that can add the second one, and the
 *     attribute is a literal in the template rather than a binding, so no caller can widen it.
 *  2. **The body is sanitised before it is written to `srcdoc`** (§7.3, ADR-0002). The frame's CSP
 *     is the second line, not the first.
 *  3. **Height comes back only from the frame itself** (§7.5). `event.origin` is the string
 *     `"null"` for an opaque origin, so checking it would accept a message from *this very mail*;
 *     the check is `event.source === frame.contentWindow`, which a mail cannot forge.
 *
 * ## What the parent does with a link
 *
 * The frame's bootstrap intercepts the click and posts the href. This component does not open
 * anything on its own: it emits `link` and the page asks the user, then calls `mail.openLink`.
 * §7.6 is "不直接跳转，确认后交系统浏览器", and putting the confirmation in the page (where the
 * dialog is) keeps this component from growing a second responsibility.
 */
const props = defineProps<{
  /** The archived HTML. Sanitised here; callers pass what the archive stored. */
  html: string | null
}>()

const emit = defineEmits<{
  /** A link inside the body was clicked. The page confirms and then opens it. */
  (event: 'link', payload: { href: string; openable: boolean }): void
  /** Images that were replaced by a placeholder, for the page's notice. */
  (event: 'blocked', payload: { urls: string[] }): void
}>()

const frame = ref<HTMLIFrameElement | null>(null)
const height = ref(160)
const ready = ref(false)

const sanitised = computed(() => sanitizeMailHtml(props.html ?? ''))

/**
 * The document for the current body.
 *
 * A fresh nonce per build, not per component: the document is what the nonce authorises, and
 * reusing one across two renders would mean a nonce that had already been written into a
 * document the mail could have read.
 *
 * **The mailbox rebuilds this component per mail**, and that is what handles the "a `srcdoc`
 * change is only read when it is set" problem: `MailDetail` keys the page on the mail id, so
 * opening a different mail mounts a new frame with a new document, scroll position and selection.
 * An earlier version also carried a `resetKey` prop and a watcher to bump a `frameVersion` on the
 * same signal — two mechanisms for one rebuild, where the watcher could never fire because the key
 * had already remounted it.
 */
const srcdoc = computed(() =>
  frameDocument({ html: sanitised.value.html, nonce: createNonce() }),
)

watch(
  sanitised,
  (value) => {
    emit('blocked', { urls: value.blockedImages })
  },
  { immediate: true },
)

/**
 * The one message handler for the frame.
 *
 * Registered on `window` (the frame posts to its parent) and removed on unmount, because a
 * listener that outlived the component would keep a detached frame's reference alive.
 */
function onMessage(event: MessageEvent): void {
  // **The source check is the security boundary.** `origin` is `"null"` for every opaque-origin
  // frame, so it cannot distinguish this mail from any other, and a sender can spoof a string
  // payload but not a window reference.
  if (event.source !== frame.value?.contentWindow) return

  const message = parseFrameMessage(event.data)
  if (message === null) return

  if (message.type === 'mail-height') {
    // The parser has already rejected non-finite and clamped absurd values; a height below the
    // floor would still collapse the pane, so the floor lives here with the reason.
    height.value = Math.max(80, message.height)
    ready.value = true
    return
  }

  if (message.type === 'mail-link') {
    emit('link', { href: message.href, openable: isOpenableLink(message.href) })
  }
}

onMounted(() => {
  window.addEventListener('message', onMessage)
})

onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
})
</script>

<template>
  <!--
    `sandbox="allow-scripts"` is written as a literal and must stay that way (§7.3). Adding
    `allow-same-origin` would give the frame this document's origin, which turns the sandbox off.
  -->
  <div class="body-frame" :data-ready="ready" data-testid="mail-body-frame">
    <iframe
      ref="frame"
      class="frame"
      sandbox="allow-scripts"
      :srcdoc="srcdoc"
      :style="{ height: `${height}px` }"
      title="邮件正文"
      data-testid="mail-body-iframe"
    ></iframe>
  </div>
</template>

<style scoped>
.body-frame {
  padding: 14px 16px;
  border-radius: var(--md-radius-panel);
  background: var(--md-mail-paper-bg);
  color: var(--md-mail-paper-text);
  color-scheme: light;
  overflow: hidden;
}

.frame {
  display: block;
  width: 100%;
  border: 0;
  /* The initial 160px is a placeholder, not a scroll region: the frame reports its own height and
     this is replaced as soon as the document lays out. */
  min-height: 80px;
}
</style>
