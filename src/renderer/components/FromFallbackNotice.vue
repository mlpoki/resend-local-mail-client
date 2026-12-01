<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'
import type { ReplyFallbackTier } from '../../shared/schemas/reply-types'
import { formatFallbackSummary } from '../pages/compose-view'

const props = defineProps<{
  tier: ReplyFallbackTier | null
  from: string | null
  matchedRecipient: string | null
  fallbackReason: string | null
  threadUncertain: boolean
  threadUncertainReason: string | null
}>()

const fallbackMessage = computed(() => {
  if (props.tier === null) return null
  return formatFallbackSummary(props.tier, props.from, props.matchedRecipient, props.fallbackReason)
})
</script>

<template>
  <div v-if="fallbackMessage !== null || threadUncertain" class="reply-notices">
    <p
      v-if="fallbackMessage !== null && tier !== null"
      class="notice-box m3-fade-in"
      :class="{ warn: tier !== 'exact' }"
      role="status"
      data-testid="from-fallback-notice"
      :data-fallback-tier="tier"
    >
      <AppIcon :name="tier === 'exact' ? 'check' : 'warning'" />
      <span>{{ fallbackMessage }}</span>
    </p>
    <p
      v-if="threadUncertain"
      class="notice-box warn m3-fade-in"
      role="status"
      data-testid="thread-uncertain-notice"
    >
      <AppIcon name="warning" />
      <span>{{ threadUncertainReason || '原邮件缺少 Message-ID，回复将作为独立邮件发送，线程关系不确定。' }}</span>
    </p>
  </div>
</template>

<style scoped>
.reply-notices { display: grid; gap: 6px; margin: 12px 0; }
.notice-box {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 10px 14px;
  border-radius: var(--md-radius-panel);
  background: var(--md-info-bg);
  color: var(--md-info-text);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.notice-box.warn { background: var(--md-warning-bg); color: var(--md-warning-text); }
</style>
