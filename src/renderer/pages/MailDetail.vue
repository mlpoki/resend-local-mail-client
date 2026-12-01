<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import MailBodyFrame from '../components/MailBodyFrame.vue'
import {
  addressOf,
  attachmentLabel,
  attachmentMeta,
  canDownload,
  canReveal,
  resyncNotice,
  textBodyPreview,
  truncateHeader,
} from '../components/mail-detail-format'
import { callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { useMail } from '../stores/mail'
import type { MailAttachment, MailDetail } from '../../shared/schemas/mail-detail'

/**
 * B-11: one mail, read out.
 *
 * The page owns three things the frame cannot: the confirmation for a body link, the download
 * command, and the raw-header panel. Everything about *how* a value reads lives in
 * `mail-detail-format.ts`; this file is layout and IPC calls.
 *
 * ## The link confirmation
 *
 * §7.6 is "不直接跳转，确认后交系统浏览器", so a click in the body emits an event here, this page
 * renders the dialog, and only an explicit 打开 calls `mail.openLink`. Two properties matter:
 *
 *  - **The address is shown in full before the decision**, not just the host: the point of a
 *    confirmation is that the user can see where they are about to go.
 *  - **A URL that fails `isOpenableLink` is shown but not offered.** The frame already refuses to
 *    navigate; this page must not hand a `file:` or `javascript:` link to the OS just because the
 *    user pressed the button the app drew.
 */
const props = defineProps<{
  mailId: string
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'reply', payload: { id: string }): void
}>()

const store = useMail()

const detail = ref<MailDetail | null>(null)
const loading = ref(true)
const loadError = ref<string | null>(null)

/** Set when the archived body had remote images replaced by placeholders. */
const blockedImages = ref<string[]>([])

/** The link the user is being asked about, or `null`. */
const pendingLink = ref<{ href: string; openable: boolean } | null>(null)
const linkError = ref<string | null>(null)

/** Raw headers start collapsed: §5.2 calls the panel an advanced surface. */
const headersOpen = ref(false)

/** Per-attachment download state, kept apart from the mail's own so one failure is local. */
const downloading = ref<Record<string, boolean>>({})
const attachmentError = ref<Record<string, string>>({})
const revealedId = ref<string | null>(null)

async function load(id: string): Promise<void> {
  loading.value = true
  loadError.value = null
  try {
    detail.value = await callIpc<MailDetail>(() => bridge().mail.get({ id }))
    blockedImages.value = []
    headersOpen.value = false
    attachmentError.value = {}
  } catch (failure) {
    detail.value = null
    loadError.value = describeFailure(failure)
  } finally {
    loading.value = false
  }
}

/**
 * The page is mounted once per mail, not reloaded in place.
 *
 * `App.vue` keys this component on the mail id, so opening a different mail unmounts this one and
 * mounts a fresh one — which means `onMounted` is the only load path that can run. There used to be
 * a `watch(() => props.mailId)` beside it "in case the id changed without a remount"; it could
 * never fire, and it is the same dead second mechanism that was removed from `MailBodyFrame`. If
 * the key is ever dropped from `App.vue`, add the watcher back *with* a test that changes the prop
 * on a mounted instance — otherwise the page would silently keep showing the first mail.
 */
onMounted(() => {
  void load(props.mailId)
})

const hasHtml = computed(() => (detail.value?.htmlBody ?? '').trim().length > 0)
const hasText = computed(() => (detail.value?.textBody ?? '').trim().length > 0)
const notice = computed(() =>
  detail.value === null ? null : resyncNotice(detail.value.syncStatus),
)

/** Only the host part, for the "blocked images" line — the full URL is in the tooltip. */
const blockedHosts = computed(() => {
  const hosts = new Set<string>()
  for (const url of blockedImages.value) {
    if (url.startsWith('cid:')) {
      hosts.add('内嵌引用')
      continue
    }
    try {
      hosts.add(new URL(url).host)
    } catch {
      hosts.add(url)
    }
  }
  return [...hosts]
})

function onLink(payload: { href: string; openable: boolean }): void {
  pendingLink.value = payload
  linkError.value = null
}

async function confirmOpenLink(): Promise<void> {
  const link = pendingLink.value
  if (link === null) return
  try {
    await callIpc<void>(() => bridge().mail.openLink({ url: link.href }))
    pendingLink.value = null
  } catch (failure) {
    // The dialog stays open with the reason: closing it would look like the link opened.
    linkError.value = describeFailure(failure)
  }
}

function cancelLink(): void {
  pendingLink.value = null
  linkError.value = null
}

async function download(attachment: MailAttachment): Promise<void> {
  downloading.value = { ...downloading.value, [attachment.id]: true }
  try {
    await callIpc<{ localPath: string }>(() =>
      bridge().attachment.download({ attachmentId: attachment.id }),
    )
    attachmentError.value = { ...attachmentError.value, [attachment.id]: '' }
    // Re-read rather than patching `detail`: the repository owns the state machine, and a local
    // guess would let the row claim `done` before the row in the database agreed.
    await load(props.mailId)
  } catch (failure) {
    attachmentError.value = {
      ...attachmentError.value,
      [attachment.id]: describeFailure(failure),
    }
  } finally {
    const next = { ...downloading.value }
    delete next[attachment.id]
    downloading.value = next
  }
}

async function reveal(attachment: MailAttachment): Promise<void> {
  try {
    await callIpc<void>(() => bridge().attachment.reveal({ attachmentId: attachment.id }))
    revealedId.value = attachment.id
  } catch (failure) {
    attachmentError.value = {
      ...attachmentError.value,
      [attachment.id]: describeFailure(failure),
    }
  }
}

/** Marks the mail read; the list store owns the optimistic rule and its rollback. */
async function markRead(): Promise<void> {
  if (detail.value === null || detail.value.syncStatus === 'failed') return
  await store.setRead(detail.value.id, true)
}
</script>

<template>
  <section class="detail" aria-labelledby="detail-title" data-testid="mail-detail">
    <header class="head">
      <button type="button" class="back" data-testid="detail-back" @click="emit('close')">
        ← 返回列表
      </button>
      <div class="head-actions">
        <button
          v-if="detail !== null"
          type="button"
          class="action"
          data-testid="detail-reply"
          @click="emit('reply', { id: detail.id })"
        >
          回复
        </button>
        <button
          v-if="detail !== null && detail.syncStatus !== 'failed'"
          type="button"
          class="link"
          data-testid="detail-mark-read"
          @click="markRead"
        >
          标为已读
        </button>
      </div>
    </header>

    <p v-if="loading" class="state" data-testid="detail-loading">正在读取…</p>

    <p v-else-if="loadError !== null" class="state error" role="alert" data-testid="detail-error">
      {{ loadError }}
    </p>

    <template v-else-if="detail !== null">
      <h2 class="subject" data-testid="detail-subject">{{ detail.subject || '（无主题）' }}</h2>

      <!-- §8: a body that never arrived must say so rather than render as an empty mail. -->
      <p v-if="notice !== null" class="notice" role="status" data-testid="detail-resync">
        {{ notice }}
      </p>

      <dl class="meta">
        <dt>发件人</dt>
        <dd data-testid="detail-from">
          <span class="name">{{ detail.from }}</span>
          <span v-if="addressOf(detail.from) !== detail.from" class="addr">{{
            addressOf(detail.from)
          }}</span>
        </dd>

        <dt>收件人</dt>
        <dd data-testid="detail-to">
          <span v-if="detail.to.length === 0" class="empty">（无记录）</span>
          <span v-for="address in detail.to" :key="address" class="addr">{{ address }}</span>
        </dd>

        <template v-if="detail.cc.length > 0">
          <dt>抄送</dt>
          <dd data-testid="detail-cc">
            <span v-for="address in detail.cc" :key="address" class="addr">{{ address }}</span>
          </dd>
        </template>

        <dt>时间</dt>
        <dd data-testid="detail-received">
          <time :datetime="detail.receivedAt">{{ new Date(detail.receivedAt).toLocaleString() }}</time>
        </dd>
      </dl>

      <!-- Body: HTML through the sandbox, plain text verbatim. Never HTML-by-inference. -->
      <div class="body">
        <MailBodyFrame
          v-if="hasHtml"
          :html="detail.htmlBody"
          @link="onLink"
          @blocked="blockedImages = $event.urls"
        />
        <pre v-else-if="hasText" class="text-body" data-testid="detail-text-body">{{
          textBodyPreview(detail.textBody)
        }}</pre>
        <p v-else class="empty-body" data-testid="detail-no-body">这封信没有正文内容。</p>
      </div>

      <!-- The ticket's third sample: say the remote images were not loaded, and by whom. -->
      <p v-if="blockedImages.length > 0" class="blocked" data-testid="detail-blocked-images">
        有 {{ blockedImages.length }} 张图片没有加载：
        {{ blockedHosts.join('、') }}。远程图片默认不请求，以免向发件人泄露你已读。
      </p>

      <section v-if="detail.attachments.length > 0" class="attachments" aria-labelledby="att-title">
        <h3 id="att-title">附件（{{ detail.attachments.length }}）</h3>
        <ul class="attachment-list" data-testid="detail-attachments">
          <li
            v-for="attachment in detail.attachments"
            :key="attachment.id"
            class="attachment"
            :data-status="attachment.downloadStatus"
            :data-testid="`attachment-${attachment.id}`"
          >
            <span class="attachment-name" data-testid="attachment-name">{{
              attachmentLabel(attachment)
            }}</span>
            <span class="attachment-meta" data-testid="attachment-meta">{{
              attachmentMeta(attachment)
            }}</span>
            <span class="attachment-actions">
              <button
                v-if="canDownload(attachment)"
                type="button"
                class="action"
                :disabled="downloading[attachment.id] === true"
                :data-testid="`attachment-download-${attachment.id}`"
                @click="download(attachment)"
              >
                {{ downloading[attachment.id] === true ? '下载中…' : attachment.downloadStatus === 'failed' ? '重试' : '下载' }}
              </button>
              <button
                v-if="canReveal(attachment)"
                type="button"
                class="action ghost"
                :data-testid="`attachment-reveal-${attachment.id}`"
                @click="reveal(attachment)"
              >
                {{ revealedId === attachment.id ? '已打开所在文件夹' : '在文件夹中显示' }}
              </button>
            </span>
            <p
              v-if="(attachmentError[attachment.id] ?? '').length > 0"
              class="attachment-error"
              role="alert"
              :data-testid="`attachment-error-${attachment.id}`"
            >
              {{ attachmentError[attachment.id] }}
            </p>
          </li>
        </ul>
      </section>

      <!-- Advanced surface: collapsed by default, and already redacted in the main process. -->
      <details
        class="headers"
        data-testid="detail-headers"
        :open="headersOpen"
        @toggle="headersOpen = ($event.target as HTMLDetailsElement).open"
      >
        <summary>原始邮件头（{{ detail.headers.length }}）</summary>
        <p v-if="detail.headers.length === 0" class="empty" data-testid="detail-headers-empty">
          这封信没有保存邮件头（正文未同步的邮件只有列表数据）。
        </p>
        <table v-else class="header-table">
          <tbody>
            <tr
              v-for="header in detail.headers"
              :key="header.name"
              :data-testid="`header-${header.name}`"
            >
              <th scope="row">{{ header.name }}</th>
              <td :title="header.value">{{ truncateHeader(header.value) }}</td>
            </tr>
          </tbody>
        </table>
      </details>
    </template>

    <!--
      §7.6's confirmation. Rendered here rather than in the frame because the frame is the
      untrusted document; a dialog a mail could draw would be a dialog a mail could approve.
    -->
    <div v-if="pendingLink !== null" class="dialog-backdrop" data-testid="link-dialog">
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="link-title">
        <h3 id="link-title">要打开这个链接吗？</h3>
        <p class="dialog-url" data-testid="link-dialog-url">{{ pendingLink.href }}</p>
        <p v-if="!pendingLink.openable" class="dialog-warn" data-testid="link-dialog-refused">
          这个链接的协议不在允许范围内（只允许 http、https、mailto），不能打开。
        </p>
        <p v-if="linkError !== null" class="dialog-warn" role="alert" data-testid="link-dialog-error">
          {{ linkError }}
        </p>
        <div class="dialog-actions">
          <button type="button" class="action ghost" data-testid="link-dialog-cancel" @click="cancelLink">
            取消
          </button>
          <button
            type="button"
            class="action"
            :disabled="!pendingLink.openable"
            data-testid="link-dialog-open"
            @click="confirmOpenLink"
          >
            用系统浏览器打开
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.detail {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 22px 24px;
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.back,
.link {
  border: 0;
  background: none;
  padding: 0;
  color: #4c7ce0;
  font-size: 13px;
  cursor: pointer;
}

.subject {
  margin: 14px 0 0;
  font-size: 20px;
  font-weight: 600;
  color: #10131a;
  word-break: break-word;
}

.notice {
  margin: 14px 0 0;
  padding: 10px 13px;
  border: 1px solid #f1d9a8;
  border-radius: 8px;
  background: #fff8e8;
  color: #7a5a15;
  font-size: 12px;
}

.meta {
  display: grid;
  grid-template-columns: 64px 1fr;
  gap: 6px 12px;
  margin: 16px 0 0;
  font-size: 13px;
}

.meta dt {
  color: #7d889c;
}

.meta dd {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  color: #1d2330;
  min-width: 0;
  word-break: break-word;
}

.name {
  font-weight: 600;
}

.addr {
  color: #46536a;
}

.body {
  margin-top: 18px;
}

.text-body {
  margin: 0;
  padding: 14px 16px;
  border: 1px solid #e3e8f1;
  border-radius: 9px;
  background: #fbfcfe;
  color: #1d2330;
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 480px;
  overflow: auto;
}

.empty-body,
.empty {
  color: #7d889c;
  font-size: 13px;
}

.blocked {
  margin: 12px 0 0;
  padding: 9px 12px;
  border: 1px solid #e3e8f1;
  border-radius: 8px;
  background: #fbfcfe;
  color: #46536a;
  font-size: 12px;
}

.attachments {
  margin-top: 24px;
}

h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.attachment-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
}

.attachment {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 0;
  border-bottom: 1px solid #eef1f6;
}

.attachment:last-child {
  border-bottom: 0;
}

.attachment-name {
  flex: 1 1 200px;
  min-width: 0;
  color: #1d2330;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-meta {
  flex: none;
  color: #7d889c;
  font-size: 12px;
}

.attachment[data-status='failed'] .attachment-meta {
  color: #8a2f2f;
}

.attachment-actions {
  flex: none;
  display: flex;
  gap: 6px;
}

.attachment-error {
  flex-basis: 100%;
  margin: 0;
  color: #8a2f2f;
  font-size: 12px;
}

.action {
  border: 1px solid #d8dfeb;
  border-radius: 7px;
  padding: 5px 12px;
  background: #ffffff;
  color: #46536a;
  font-size: 12px;
  cursor: pointer;
}

.action:disabled {
  color: #a9b2c3;
  cursor: not-allowed;
}

.action.ghost {
  border-style: dashed;
}

.headers {
  margin-top: 24px;
  font-size: 12px;
}

.headers summary {
  color: #4c7ce0;
  cursor: pointer;
}

.header-table {
  width: 100%;
  margin-top: 10px;
  border-collapse: collapse;
  table-layout: fixed;
}

.header-table th {
  width: 160px;
  padding: 5px 8px 5px 0;
  text-align: left;
  vertical-align: top;
  color: #7d889c;
  font-weight: 500;
  word-break: break-all;
}

.header-table td {
  padding: 5px 0;
  color: #46536a;
  word-break: break-all;
}

.state {
  margin: 18px 0 0;
  color: #46536a;
  font-size: 13px;
}

.state.error {
  color: #8a2f2f;
}

.dialog-backdrop {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(16, 19, 26, 0.42);
  z-index: 10;
}

.dialog {
  width: min(560px, 100%);
  padding: 20px 22px;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 18px 44px rgba(16, 19, 26, 0.22);
}

.dialog h3 {
  margin: 0;
  font-size: 16px;
}

.dialog-url {
  margin: 12px 0 0;
  padding: 9px 11px;
  border: 1px solid #e3e8f1;
  border-radius: 8px;
  background: #fbfcfe;
  color: #1d2330;
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
}

.dialog-warn {
  margin: 12px 0 0;
  color: #8a2f2f;
  font-size: 12px;
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
</style>
