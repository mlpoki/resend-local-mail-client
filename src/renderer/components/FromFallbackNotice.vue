<script setup lang="ts">
import { computed } from 'vue'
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
      class="notice-box"
      :class="{ warn: tier !== 'exact' }"
      role="status"
      data-testid="from-fallback-notice"
      :data-fallback-tier="tier"
    >
      {{ fallbackMessage }}
    </p>
    <p
      v-if="threadUncertain"
      class="notice-box warn"
      role="status"
      data-testid="thread-uncertain-notice"
    >
      {{ threadUncertainReason || '原邮件缺少 Message-ID，回复将作为独立邮件发送，线程关系不确定。' }}
    </p>
  </div>
</template>

<style scoped>
.reply-notices {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.notice-box {
  margin: 0;
  padding: 9px 12px;
  border: 1px solid #c8d6f0;
  border-radius: 8px;
  background: #f0f5ff;
  color: #2851a3;
  font-size: 13px;
}

.notice-box.warn {
  border-color: #ebd3a2;
  background: #fff9eb;
  color: #7a5a15;
}
</style>
