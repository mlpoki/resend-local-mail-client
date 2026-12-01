<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { OutboundUnknownDecision } from '../../shared/schemas/outbound'
import type { OutboundEmail } from '../../shared/schemas/outbound-types'
import { describeCode } from '../lib/api'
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
 * Keeps layout minimal (visual polish is deferred to #14.5) while enforcing
 * every domain distinction from `CONTEXT.md`:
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
</script>

<template>
  <section class="outbound-page" data-testid="outbound-page">
    <header class="page-head">
      <div>
        <h2>已发送</h2>
        <p class="subtitle">草稿、发送结果与人工处置记录</p>
      </div>
      <button
        type="button"
        class="btn-secondary"
        data-testid="outbound-refresh"
        :disabled="outbound.loading.value"
        @click="outbound.refresh()"
      >
        {{ outbound.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <p v-if="outbound.error.value !== null" class="banner-error" data-testid="outbound-list-error">
      {{ describeCode(outbound.error.value.code) }}
    </p>

    <p
      v-if="outbound.resolveError.value !== null"
      class="banner-error"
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
            <span data-testid="outbound-from">发件：{{ formatSenderAddress(row) }}</span>
            <span data-testid="outbound-to">收件：{{ formatRecipients(row) }}</span>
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
            {{ row.errorCode ? `[${row.errorCode}] ` : '' }}{{ row.errorMessage ?? '' }}
          </p>
        </div>

        <div class="row-actions">
          <button
            v-if="row.status === 'draft'"
            type="button"
            class="btn-secondary"
            data-testid="outbound-resume-draft"
            @click="emit('open-draft', { id: row.id })"
          >
            继续编辑
          </button>

          <template v-if="row.status === 'unknown'">
            <button
              type="button"
              class="btn-secondary"
              data-testid="outbound-action-resend"
              :disabled="outbound.resolvingId.value === row.id"
              @click="requestConfirm(row.id, 'resend')"
            >
              确认未发出，重新发送
            </button>
            <button
              type="button"
              class="btn-secondary"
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
          class="confirm-box"
          data-testid="outbound-confirm-dialog"
        >
          <p class="confirm-text">{{ confirmMessage(pendingConfirm.decision) }}</p>
          <div class="confirm-actions">
            <button
              type="button"
              class="btn-primary"
              data-testid="outbound-confirm-submit"
              :disabled="outbound.resolvingId.value === row.id"
              @click="submitConfirm()"
            >
              确认执行
            </button>
            <button
              type="button"
              class="btn-secondary"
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
        class="btn-secondary"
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
.outbound-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.page-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.page-head h2 {
  margin: 0;
  font-size: 20px;
}

.subtitle {
  margin: 4px 0 0;
  color: #5a6b8c;
  font-size: 13px;
}

.banner-error {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid #e7b5b5;
  border-radius: 8px;
  background: #fdf2f2;
  color: #9e2a2b;
  font-size: 13px;
}

.empty-state {
  padding: 32px;
  border: 1px dashed #d8dfeb;
  border-radius: 10px;
  text-align: center;
  color: #5a6b8c;
  font-size: 14px;
}

.outbound-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.outbound-row {
  padding: 14px 16px;
  border: 1px solid #d8dfeb;
  border-radius: 10px;
  background: #ffffff;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.subject {
  font-size: 15px;
}

.status-badge {
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid #d8dfeb;
  background: #f5f7fb;
}

.status-badge[data-status-kind='accepted'] {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}

.status-badge[data-status-kind='manual_accepted'] {
  border-color: #c8d6f0;
  background: #f0f5ff;
  color: #2851a3;
}

.status-badge[data-status-kind='unknown'] {
  border-color: #ebd3a2;
  background: #fff9eb;
  color: #8a5a00;
}

.status-badge[data-status-kind='failed'] {
  border-color: #e7b5b5;
  background: #fdf2f2;
  color: #9e2a2b;
}

.row-parties {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  color: #46546d;
  font-size: 13px;
}

.row-times {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: #46546d;
  font-size: 13px;
}

.row-error {
  margin: 0;
  color: #9e2a2b;
  font-size: 12px;
}

.row-actions,
.confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.confirm-box {
  padding: 10px 12px;
  border: 1px solid #ebd3a2;
  border-radius: 8px;
  background: #fffaf0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.confirm-text {
  margin: 0;
  font-size: 13px;
  color: #6b4600;
}

.btn-primary,
.btn-secondary {
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}

.btn-primary {
  border: 1px solid #3c6bd4;
  background: #4c7ce0;
  color: #ffffff;
}

.btn-secondary {
  border: 1px solid #d8dfeb;
  background: #ffffff;
  color: #1d2330;
}

.btn-primary:disabled,
.btn-secondary:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.pager {
  display: flex;
  justify-content: center;
}
</style>
