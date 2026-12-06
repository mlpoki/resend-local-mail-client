<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import MailDeleteDialog from '../components/MailDeleteDialog.vue'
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
import { senderLabel } from '../components/mail-list-format'
import { callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { showToast } from '../stores/context-menu'
import { useMail } from '../stores/mail'
import { useSettings } from '../stores/settings'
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

const deleteTarget = ref<{ id: string } | null>(null)
const store = useMail()
const settingsStore = useSettings()

const detail = ref<MailDetail | null>(null)
const loading = ref(true)
const loadError = ref<string | null>(null)

/** The link the user is being asked about, or `null`. */
const pendingLink = ref<{ href: string; openable: boolean } | null>(null)
const linkError = ref<string | null>(null)

/** Raw headers start collapsed: §5.2 calls the panel an advanced surface. */
const headersOpen = ref(false)

/** Per-attachment download state, kept apart from the mail's own so one failure is local. */
const downloading = ref<Record<string, boolean>>({})
const batchLoadingAttachments = ref(false)
const autoTriggered = ref(false)
const attachmentError = ref<Record<string, string>>({})
const revealedId = ref<string | null>(null)

const pendingAttachments = computed<MailAttachment[]>(() =>
  (detail.value?.attachments ?? []).filter(
    (attachment) => attachment.downloadStatus !== 'done' && canDownload(attachment),
  ),
)

async function load(id: string): Promise<void> {
  loading.value = true
  loadError.value = null
  try {
    if (settingsStore.loading.value) {
      await settingsStore.refresh()
    }
    detail.value = await callIpc<MailDetail>(() => bridge().mail.get({ id }))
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
onMounted(async () => {
  await load(props.mailId)
  if (
    !autoTriggered.value &&
    settingsStore.settings.value.autoDownloadAttachments &&
    pendingAttachments.value.length > 0
  ) {
    autoTriggered.value = true
    await downloadAllAttachments()
  }
})

const hasHtml = computed(() => (detail.value?.htmlBody ?? '').trim().length > 0)
const hasText = computed(() => (detail.value?.textBody ?? '').trim().length > 0)
const notice = computed(() =>
  detail.value === null ? null : resyncNotice(detail.value.syncStatus),
)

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

async function downloadAllAttachments(): Promise<void> {
  if (batchLoadingAttachments.value) return
  const targets = [...pendingAttachments.value]
  if (targets.length === 0) return

  batchLoadingAttachments.value = true
  try {
    for (const attachment of targets) {
      downloading.value = { ...downloading.value, [attachment.id]: true }
      try {
        await callIpc<{ localPath: string }>(() =>
          bridge().attachment.download({ attachmentId: attachment.id }),
        )
        attachmentError.value = { ...attachmentError.value, [attachment.id]: '' }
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
    await load(props.mailId)
  } finally {
    batchLoadingAttachments.value = false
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

async function moveToTrash(): Promise<void> {
  if (detail.value === null) return
  const outcome = await store.softDelete(detail.value.id)
  if (outcome.ok) {
    showToast('已移至回收站')
    emit('close')
  }
}

async function restoreFromTrash(): Promise<void> {
  if (detail.value === null) return
  const outcome = await store.restore(detail.value.id)
  if (outcome.ok) {
    showToast('已恢复邮件')
    emit('close')
  }
}
</script>

<template>
  <section class="detail" aria-labelledby="detail-title" data-testid="mail-detail">
    <header class="head">
      <button type="button" class="m3-button m3-button--text" data-testid="detail-back" @click="emit('close')">
        <AppIcon name="back" />
        返回列表
      </button>
      <div v-if="detail !== null" class="head-actions">
        <button
          type="button"
          class="m3-button"
          data-testid="detail-reply"
          @click="emit('reply', { id: detail.id })"
        >
          <AppIcon name="reply" />
          回复
        </button>
        <button
          v-if="detail.syncStatus !== 'failed'"
          type="button"
          class="m3-button m3-button--text"
          data-testid="detail-mark-read"
          @click="markRead"
        >
          标为已读
        </button>
        <button
          v-if="pendingAttachments.length > 0"
          type="button"
          class="m3-button m3-button--text"
          :disabled="batchLoadingAttachments"
          data-testid="detail-load-attachments"
          @click="downloadAllAttachments"
        >
          <AppIcon name="attachment" />
          {{ batchLoadingAttachments ? '加载中…' : '加载附件' }}
        </button>
        <button
          v-if="detail.deletedAt"
          type="button"
          class="m3-button m3-button--text"
          data-testid="detail-restore"
          @click="restoreFromTrash"
        >
          <AppIcon name="restore" />
          恢复邮件
        </button>
        <button
          v-else
          type="button"
          class="m3-button m3-button--text detail-delete-btn"
          data-testid="detail-delete"
          @click="moveToTrash"
        >
          <AppIcon name="trash" />
          删除
        </button>
        <button type="button" class="m3-button m3-button--text detail-delete-btn"
          data-testid="detail-permanent-delete" @click="deleteTarget = { id: detail.id }">
          <AppIcon name="permanentDelete" />
          彻底删除
        </button>
      </div>
    </header>
    <MailDeleteDialog v-if="deleteTarget" :target="deleteTarget"
      @cancel="deleteTarget = null" @deleted="deleteTarget = null; emit('close')" />

    <p v-if="loading" class="state" data-testid="detail-loading">正在读取…</p>

    <p v-else-if="loadError !== null" class="state error m3-fade-in" role="alert" data-testid="detail-error">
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
          <span v-if="senderLabel(detail.from) !== addressOf(detail.from)" class="name">{{ senderLabel(detail.from) }}</span>
          <span class="addr">{{ addressOf(detail.from) }}</span>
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
        />
        <pre v-else-if="hasText" class="text-body" data-testid="detail-text-body">{{
          textBodyPreview(detail.textBody)
        }}</pre>
        <p v-else class="empty-body" data-testid="detail-no-body">这封信没有正文内容。</p>
      </div>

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
            <AppIcon name="attachment" />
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
                class="m3-button"
                :disabled="downloading[attachment.id] === true"
                :data-testid="`attachment-download-${attachment.id}`"
                @click="download(attachment)"
              >
                {{ downloading[attachment.id] === true ? '下载中…' : attachment.downloadStatus === 'failed' ? '重试' : '下载' }}
              </button>
              <button
                v-if="canReveal(attachment)"
                type="button"
                class="m3-button m3-button--text"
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
    <Transition name="m3-dialog">
      <div v-if="pendingLink !== null" class="dialog-backdrop" data-testid="link-dialog">
        <div class="link-dialog" role="dialog" aria-modal="true" aria-labelledby="link-title">
          <h3 id="link-title">要打开这个链接吗？</h3>
          <p class="dialog-url" data-testid="link-dialog-url">{{ pendingLink.href }}</p>
          <p v-if="!pendingLink.openable" class="dialog-warn" data-testid="link-dialog-refused">
            这个链接的协议不在允许范围内（只允许 http、https、mailto），不能打开。
          </p>
          <p v-if="linkError !== null" class="dialog-warn" role="alert" data-testid="link-dialog-error">
            {{ linkError }}
          </p>
          <div class="dialog-actions">
            <button type="button" class="m3-button m3-button--text" data-testid="link-dialog-cancel" @click="cancelLink">
              取消
            </button>
            <button
              type="button"
              class="m3-button m3-button--filled"
              :disabled="!pendingLink.openable"
              data-testid="link-dialog-open"
              @click="confirmOpenLink"
            >
              用系统浏览器打开
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-low);
}
.head-actions .m3-button {
  min-height: 34px;
  padding: 4px 14px;
}
.head-actions .detail-delete-btn {
  color: var(--md-danger-text);
}
.head-actions .detail-delete-btn:hover {
  background: var(--md-danger-bg);
}
.head .app-icon { width: 17px; height: 17px; }

.subject { margin: 18px 0 0; font-size: 22px; font-weight: 650; line-height: 1.35; overflow-wrap: anywhere; }

.notice {
  margin: 14px 0 0;
  padding: 10px 14px;
  border-radius: var(--md-radius-input);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.meta {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 6px 12px;
  margin: 16px 0 0;
  padding: 14px 16px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container-low);
  font-size: 13px;
}
.meta dt { color: var(--md-text-muted); }
.meta dd { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0; overflow-wrap: anywhere; }
.name { font-weight: 650; }
.addr { color: var(--md-text-secondary); font-family: var(--font-mono); }

.body { margin-top: 16px; }
.text-body {
  margin: 0;
  max-height: 480px;
  padding: 16px;
  border-radius: var(--md-radius-panel);
  background: var(--md-mail-paper-bg);
  color: var(--md-mail-paper-text);
  font-size: 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow: auto;
}
.empty-body, .empty, .state { color: var(--md-text-muted); }

.attachments, .headers { margin-top: 24px; }
h3 { margin: 0; font-size: 15px; font-weight: 650; }

.attachment-list { display: grid; gap: 6px; margin: 10px 0 0; padding: 0; list-style: none; }
.attachment {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 8px 12px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container-low);
}
.attachment > .app-icon { color: var(--md-text-secondary); }
.attachment-name {
  flex: 1 1 180px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attachment-meta { flex: none; color: var(--md-text-muted); font-size: 12px; }
.attachment[data-status='failed'] .attachment-meta, .attachment-error, .state.error { color: var(--md-danger-text); }
.attachment[data-status='downloaded'] .attachment-meta { color: var(--md-success-text); }
.attachment-actions { display: flex; flex: none; gap: 4px; }
.attachment-error { flex-basis: 100%; margin: 0; font-size: 12px; }

.headers {
  padding: 12px 16px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container-low);
}
.headers summary { color: var(--md-text-secondary); font-weight: 600; cursor: pointer; }
.header-table {
  width: 100%;
  margin-top: 10px;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 12px;
  animation: m3-fade-in var(--md-motion-enter-duration) var(--md-motion-emphasized);
}
.header-table th, .header-table td { padding: 6px 8px 6px 0; border-top: 1px solid var(--md-hairline); overflow-wrap: anywhere; }
.header-table th { width: 160px; text-align: left; vertical-align: top; color: var(--md-text-muted); font-weight: 500; }
.header-table td { font-family: var(--font-mono); }

.dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgb(0 0 0 / 48%);
}
.link-dialog {
  width: min(560px, 100%);
  padding: 24px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-workspace);
  background: var(--md-popover-bg, var(--md-surface-container));
  backdrop-filter: var(--md-glass-filter, none);
  box-shadow: 0 12px 36px rgb(0 0 0 / 20%);
}
.link-dialog h3 { font-size: 19px; }
.dialog-url {
  max-height: 35vh;
  margin: 12px 0 0;
  padding: 10px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container-low);
  font: 13px / 1.6 var(--font-mono);
  overflow-wrap: anywhere;
  overflow: auto;
}
.dialog-warn { margin: 12px 0 0; color: var(--md-danger-text); font-size: 13px; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
</style>
