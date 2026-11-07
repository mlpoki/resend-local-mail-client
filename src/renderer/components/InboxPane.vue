<script setup lang="ts">
import { computed } from 'vue'

/**
 * Inbox shell.
 *
 * This task owns the two states the inbox must distinguish at the top of the
 * pane (implementation spec A-11):
 *   - no credential at all → a guide bar pointing at setup, never a blocked UI;
 *   - no usable receiving channel → "go configure a domain", which is *not* the
 *     same thing as "no mail yet" (`docs/v1-scope.md` §9).
 */
const props = defineProps<{
  configured: boolean
  /** True when at least one receiving channel exists. A11 wires the real value. */
  hasReceivingChannel: boolean
}>()

const emit = defineEmits<{
  (event: 'configure'): void
  (event: 'configure-domain'): void
}>()

/**
 * Whichever prerequisite is missing first. The inbox is never blocked: with no
 * key the list simply stays empty and the bar explains why.
 */
const guide = computed<'credentials' | 'domain' | null>(() => {
  if (!props.configured) return 'credentials'
  if (!props.hasReceivingChannel) return 'domain'
  return null
})
</script>

<template>
  <section class="inbox" aria-labelledby="inbox-title">
    <header class="head">
      <h2 id="inbox-title">收件箱</h2>
      <button type="button" class="link" @click="emit('configure')">凭据设置</button>
    </header>

    <div v-if="guide === 'credentials'" class="guide" role="status" data-testid="guide-credentials">
      <span>还没有配置 API Key，收件不会开始。</span>
      <button type="button" class="action" @click="emit('configure')">去配置</button>
    </div>

    <div v-else-if="guide === 'domain'" class="guide" role="status" data-testid="guide-domain">
      <span>还没有可用的收件通道，来信无处可落。</span>
      <button type="button" class="action" @click="emit('configure-domain')">去配置域名</button>
    </div>

    <div class="empty" data-testid="inbox-empty">
      <p class="empty-title">这里还没有邮件</p>
      <!-- ADR-0001 consequence: this line must be explicit, not left blank. -->
      <p class="empty-note">不展示 Resend 的 Inbox，收件只走 Catch-all。</p>
    </div>
  </section>
</template>

<style scoped>
.inbox {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 22px 24px;
}

.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
}

h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.link {
  border: 0;
  background: none;
  padding: 0;
  color: #4c7ce0;
  font-size: 13px;
  cursor: pointer;
}

.guide {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 16px;
  padding: 11px 14px;
  border: 1px solid #f1d9a8;
  border-radius: 9px;
  background: #fff8e8;
  color: #7a5a15;
  font-size: 13px;
}

.action {
  flex: none;
  border: 1px solid #d9c391;
  border-radius: 7px;
  padding: 6px 14px;
  background: #ffffff;
  color: #7a5a15;
  font-size: 13px;
  cursor: pointer;
}

.empty {
  margin-top: 28px;
  padding: 40px 20px;
  border: 1px dashed #d8dfeb;
  border-radius: 10px;
  text-align: center;
}

.empty-title {
  margin: 0;
  font-size: 15px;
  color: #46536a;
}

.empty-note {
  margin: 8px 0 0;
  font-size: 12px;
  color: #7d889c;
}
</style>
