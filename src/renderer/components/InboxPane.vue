<script setup lang="ts">
import { computed, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import MailList from './MailList.vue'
import { FOLDER_TABS } from './mail-list-format'
import { inboxEmptyTitle, inboxGuide } from './inbox-guide'
import { callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { showToast } from '../stores/context-menu'
import MailDeleteDialog from './MailDeleteDialog.vue'
import { useMail } from '../stores/mail'

const props = defineProps<{
  configured: boolean
  /** `true` = at least one domain canReceive, `false` = none can, `null` = unknown. */
  receiving: boolean | null
  syncState?: 'idle' | 'syncing' | 'ok' | 'failed' | null
  mailCount?: number | null
}>()

const emit = defineEmits<{
  (event: 'configure'): void
  (event: 'open-domains'): void
  (event: 'open', payload: { id: string }): void
  (event: 'reply', payload: { id: string }): void
}>()

const mail = useMail()

const folderTitle = computed(
  () => FOLDER_TABS.find((tab) => tab.folder === mail.folder.value)?.label ?? '收件箱',
)

const guide = computed(() => inboxGuide(props.configured, props.receiving))
const emptyTitle = computed(() =>
  inboxEmptyTitle(
    props.configured,
    props.receiving,
    props.syncState ?? null,
    props.mailCount ?? null,
  ),
)

const showEmpty = computed(() => props.mailCount === null || props.mailCount === 0)
const unreadOnScreen = computed(() => mail.rows.value.filter((row) => !row.isRead).length)
const trashCount = ref<number | null>(null)

async function openEmptyTrash(): Promise<void> {
  try {
    // Emptying trash includes mail outside the current search or address filter.
    const page = await callIpc<{ total: number }>(() => bridge().mail.list({ folder: 'trash', limit: 1 }))
    if (mail.folder.value === 'trash' && page.total > 0) trashCount.value = page.total
  } catch (error) {
    showToast(describeFailure(error))
  }
}
</script>

<template>
  <section
    class="inbox"
    aria-labelledby="inbox-title"
    :data-receiving="receiving === null ? 'unknown' : String(receiving)"
  >
    <header class="head">
      <div class="head-left">
        <h2 id="inbox-title">{{ folderTitle }}</h2>
        <span v-if="mail.address.value !== null" class="active-filter m3-mono">
          {{ mail.address.value }}
          <button
            type="button"
            class="active-filter-clear"
            aria-label="清除地址筛选"
            @click="mail.setAddress(null); void mail.refresh()"
          >
            <AppIcon name="close" />
          </button>
        </span>
      </div>
      <div class="head-actions">
        <button
          v-if="!showEmpty && mail.folder.value === 'trash' && mail.total.value > 0"
          type="button"
          class="m3-button m3-button--text empty-trash-btn"
          data-testid="mail-empty-trash"
          @click="openEmptyTrash"
        >
          <AppIcon name="trash" />
          清空回收站
        </button>
        <button
          v-else-if="!showEmpty && mail.folder.value !== 'trash' && unreadOnScreen > 0"
          type="button"
          class="m3-button m3-button--text"
          data-testid="mail-mark-page-read"
          @click="mail.markPageRead()"
        >
          把本页 {{ unreadOnScreen }} 封标为已读
        </button>
        <button type="button" class="m3-button m3-button--text" @click="emit('configure')">凭据设置</button>
      </div>
    </header>

    <div
      v-if="guide === 'credentials'"
      class="guide m3-fade-in"
      role="status"
      data-testid="guide-credentials"
    >
      <AppIcon name="warning" />
      <span>还没有配置 API Key，收件不会开始。</span>
      <button type="button" class="action m3-button m3-button--text" @click="emit('configure')">去配置</button>
    </div>

    <div
      v-else-if="guide === 'receiving'"
      class="guide m3-fade-in"
      role="status"
      data-testid="guide-receiving"
    >
      <AppIcon name="warning" />
      <span>还没有可用的收件通道。需要一个已开启 Receiving 的域名，并加上它要求的 MX 记录。</span>
      <button type="button" class="action m3-button m3-button--text" @click="emit('open-domains')">去配置域名</button>
    </div>

    <div v-if="showEmpty" class="empty" data-testid="inbox-empty">
      <span class="empty-icon"><AppIcon name="inbox" /></span>
      <p class="empty-title">{{ emptyTitle }}</p>
      <!-- ADR-0001 consequence: this line must be explicit, not left blank. -->
      <p class="empty-note">不展示 Resend 的 Inbox，收件只走 Catch-all。</p>
    </div>

    <div v-else class="mail" data-testid="inbox-has-mail">
      <MailList @open="emit('open', $event)" @reply="emit('reply', $event)" />
    </div>

    <MailDeleteDialog v-if="trashCount !== null" :target="{ count: trashCount }"
      @cancel="trashCount = null" @deleted="trashCount = null" />
  </section>
</template>

<style scoped>
.inbox.m3-workspace {
  padding: 16px 22px 12px;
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
  gap: 6px;
  flex: none;
}

.head-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  min-width: 0;
}

h2 {
  margin: 0;
  font-size: 22px;
  line-height: 1.25;
  font-weight: 650;
}

.active-filter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
  font-size: 12px;
  font-weight: 600;
}

.active-filter-clear {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.active-filter-clear .app-icon {
  width: 12px;
  height: 12px;
}

.guide {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 14px;
  padding: 10px 14px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: color-mix(in srgb, var(--md-warning-bg) 82%, transparent);
  color: var(--md-warning-text);
}

.guide > span { flex: 1; }
.guide button { flex: none; color: inherit; }

.empty {
  display: grid;
  justify-items: center;
  padding: 40px 20px 48px;
  text-align: center;
}

.empty-icon {
  display: grid;
  place-items: center;
  width: 54px;
  height: 54px;
  margin-bottom: 14px;
  border-radius: var(--md-radius-panel);
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
}

.empty-icon .app-icon { width: 25px; height: 25px; }
.empty-title { margin: 0; font-size: 16px; font-weight: 600; }
.empty-note { margin: 6px 0 0; color: var(--md-text-muted); }
.mail { margin-top: 6px; }

.empty-trash-btn {
  color: var(--md-danger-text);
}

.empty-trash-btn:hover {
  background: var(--md-danger-bg);
}

</style>
