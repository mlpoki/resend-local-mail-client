<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { OutboundUnknownDecision } from '../../shared/schemas/outbound'
import type { OutboundEmail } from '../../shared/schemas/outbound-types'
import AppIcon from '../components/AppIcon.vue'
import { describeCode } from '../lib/api'
import { copyText, openContextMenu } from '../stores/context-menu'
import { useOutbound } from '../stores/outbound'
import {
  describeOutboundStatus,
  formatAcceptedTime,
  formatDeliveredTime,
  formatRecipients,
  formatSenderAddress,
} from './outbound-view'

/**
 * Sent & Outbound records page (C-08).
 *
 * Preserves the domain distinctions from `CONTEXT.md`:
 * - Accepted time and delivery time live in separate columns (`未知` when no event).
 * - Manual acceptance renders as 「接受（人工确认）」, distinct from real acceptance.
 * - Both `unknown` resolutions (`resend` and `accept`) require explicit two-step confirmation.
 */
const emit = defineEmits<{
  (event: 'open-draft', payload: { id: string }): void
}>()

const outbound = useOutbound()
const pendingConfirm = ref<{ id: string; decision: OutboundUnknownDecision } | null>(null)

const viewRows = computed(() =>
  outbound.rows.value.map((row) => ({
    row,
    statusView: describeOutboundStatus(row),
  })),
)

onMounted(() => {
  void outbound.refresh()
})

function requestConfirm(id: string, decision: OutboundUnknownDecision): void {
  pendingConfirm.value = { id, decision }
}

function cancelConfirm(): void {
  pendingConfirm.value = null
}

async function submitConfirm(): Promise<void> {
  const current = pendingConfirm.value
  if (current === null) return
  const ok = await outbound.resolveUnknown(current.id, current.decision)
  if (ok) {
    pendingConfirm.value = null
  }
}

function isConfirming(row: OutboundEmail): boolean {
  return pendingConfirm.value?.id === row.id
}

function confirmMessage(decision: OutboundUnknownDecision): string {
  return decision === 'resend'
    ? '确认上次请求未发出并创建新记录重新发送？原未知记录将保留以便追溯。'
    : '确认这封信确实已发出？将标记为「接受（人工确认）」且不再追踪或重发。'
}

function openOutboundMenu(row: OutboundEmail, event: MouseEvent): void {
  openContextMenu(event, [
    {
      label: '继续编辑草稿',
      icon: 'edit',
      disabled: row.status !== 'draft',
      action: () => emit('open-draft', { id: row.id }),
    },
    {
      label: '复制收件人地址',
      icon: 'copy',
      action: () => copyText(formatRecipients(row), '已复制收件人地址'),
    },
    {
      label: '复制邮件主题',
      icon: 'copy',
      action: () => copyText(row.subject || '（无主题）', '已复制邮件主题'),
    },
  ])
}
</script>

<template>
  <section class="outbound-page" data-testid="outbound-page">
    <header class="m3-page-head">
      <div>
        <h2>已发送</h2>
        <p>草稿、发送结果与人工处置记录</p>
      </div>
      <button
        type="button"
        class="m3-button"
        data-testid="outbound-refresh"
        :disabled="outbound.loading.value"
        @click="outbound.refresh()"
      >
        <AppIcon name="refresh" />
        {{ outbound.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <p v-if="outbound.error.value !== null" class="banner-error m3-fade-in" data-testid="outbound-list-error">
      {{ describeCode(outbound.error.value.code) }}
    </p>

    <p
      v-if="outbound.resolveError.value !== null"
      class="banner-error m3-fade-in"
      data-testid="outbound-resolve-error"
    >
      {{ outbound.resolveError.value }}
    </p>

    <div
      v-if="outbound.loaded.value && viewRows.length === 0"
      class="empty-state"
      data-testid="outbound-empty"
    >
      还没有发送或草稿记录。
    </div>

    <ul v-else class="outbound-list" data-testid="outbound-list">
      <li
        v-for="{ row, statusView } in viewRows"
        :key="row.id"
        class="outbound-row"
        data-testid="outbound-row"
        :data-outbound-id="row.id"
        :data-status="statusView.kind"
        @contextmenu.prevent="openOutboundMenu(row, $event)"
      >
        <div class="row-main">
          <div class="row-top">
            <strong class="subject" data-testid="outbound-subject">
              {{ row.subject || '（无主题）' }}
            </strong>
            <span
              class="status-badge"
              data-testid="outbound-status"
              :data-status-kind="statusView.kind"
            >
              {{ statusView.label }}
            </span>
          </div>

          <div class="row-parties">
            <span data-testid="outbound-from">发件：<span class="m3-mono">{{ formatSenderAddress(row) }}</span></span>
            <span data-testid="outbound-to">收件：<span class="m3-mono">{{ formatRecipients(row) }}</span></span>
          </div>

          <div class="row-times">
            <div class="time-col" data-testid="outbound-accepted-at">
              接受时间：{{ formatAcceptedTime(row.acceptedAt) }}
            </div>
            <div class="time-col" data-testid="outbound-delivered-at">
              投递时间：{{ formatDeliveredTime(row.deliveredAt) }}
            </div>
          </div>

          <p
            v-if="
              (row.status === 'failed' || row.status === 'unknown') &&
              (row.errorMessage !== null || row.errorCode !== null)
            "
            class="row-error"
            data-testid="outbound-error"
          >
            <code v-if="row.errorCode">[{{ row.errorCode }}] </code>{{ row.errorMessage ?? '' }}
          </p>
        </div>

        <div class="row-actions">
          <button
            v-if="row.status === 'draft'"
            type="button"
            class="m3-button"
            data-testid="outbound-resume-draft"
            @click="emit('open-draft', { id: row.id })"
          >
            继续编辑
          </button>

          <template v-if="row.status === 'unknown'">
            <button
              type="button"
              class="m3-button unknown-action"
              data-testid="outbound-action-resend"
              :disabled="outbound.resolvingId.value === row.id"
              @click="requestConfirm(row.id, 'resend')"
            >
              确认未发出，重新发送
            </button>
            <button
              type="button"
              class="m3-button unknown-action"
              data-testid="outbound-action-accept"
              :disabled="outbound.resolvingId.value === row.id"
              @click="requestConfirm(row.id, 'accept')"
            >
              标记为已发送
            </button>
          </template>
        </div>

        <div
          v-if="isConfirming(row) && pendingConfirm !== null"
          class="confirm-box m3-fade-in"
          data-testid="outbound-confirm-dialog"
        >
          <p class="confirm-text">{{ confirmMessage(pendingConfirm.decision) }}</p>
          <div class="confirm-actions">
            <button
              type="button"
              class="m3-button m3-button--filled"
              data-testid="outbound-confirm-submit"
              :disabled="outbound.resolvingId.value === row.id"
              @click="submitConfirm()"
            >
              确认执行
            </button>
            <button
              type="button"
              class="m3-button m3-button--text"
              data-testid="outbound-confirm-cancel"
              :disabled="outbound.resolvingId.value === row.id"
              @click="cancelConfirm()"
            >
              取消
            </button>
          </div>
        </div>
      </li>
    </ul>

    <div v-if="outbound.nextCursor.value !== null" class="pager">
      <button
        type="button"
        class="m3-button"
        data-testid="outbound-load-more"
        :disabled="outbound.loadingMore.value"
        @click="outbound.loadMore()"
      >
        {{ outbound.loadingMore.value ? '加载中…' : '加载更多' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.banner-error {
  margin: 12px 0;
  padding: 10px 14px;
  border-radius: var(--md-radius-input);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}
.empty-state { padding: 36px 20px; text-align: center; color: var(--md-text-muted); }
.outbound-list { margin: 0; padding: 0; list-style: none; }
.outbound-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px 18px;
  padding: 13px 4px;
  border-top: 1px solid var(--md-hairline);
  transition: background-color var(--md-motion-state);
}
.outbound-row:hover { background: var(--md-surface-container-low); }
.row-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.subject { font-weight: 650; overflow-wrap: anywhere; }
.status-badge {
  padding: 2px 9px;
  border-radius: var(--md-radius-pill);
  background: var(--md-neutral-bg);
  color: var(--md-neutral-text);
  font-size: 12px;
  font-weight: 650;
}
.status-badge[data-status-kind='accepted'] { background: var(--md-success-bg); color: var(--md-success-text); }
.status-badge:is([data-status-kind='manual_accepted'], [data-status-kind='sending']) { background: var(--md-info-bg); color: var(--md-info-text); }
.status-badge[data-status-kind='unknown'] { background: var(--md-warning-bg); color: var(--md-warning-text); }
.status-badge[data-status-kind='failed'] { background: var(--md-danger-bg); color: var(--md-danger-text); }

.row-parties { display: flex; flex-wrap: wrap; gap: 2px 16px; margin-top: 5px; color: var(--md-text-secondary); font-size: 13px; overflow-wrap: anywhere; }
.row-parties > span { min-width: 0; }
.row-times {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  max-width: 460px;
  margin-top: 6px;
  color: var(--md-text-muted);
  font-size: 12px;
}
.row-error { margin: 8px 0 0; color: var(--md-danger-text); font-size: 13px; overflow-wrap: anywhere; }
.row-actions:empty { display: none; }
.row-actions, .confirm-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.unknown-action { background: var(--md-warning-bg); color: var(--md-warning-text); }
.confirm-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  grid-column: 1 / -1;
  padding: 10px 14px;
  border-radius: var(--md-radius-panel);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
}
.confirm-text { margin: 0; }
.confirm-actions { flex: none; }
.confirm-actions .m3-button--text { color: inherit; }
.pager { margin-top: 16px; text-align: center; }
</style>
