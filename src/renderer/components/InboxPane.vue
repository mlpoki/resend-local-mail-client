<script setup lang="ts">
/**
 * Inbox shell.
 *
 * At this point in the build the inbox has exactly one prerequisite it can
 * actually evaluate: whether an API key is configured. The empty state must not
 * claim "no mail yet" while a prerequisite is missing (`docs/v1-scope.md` §9),
 * so the guide bar explains the real cause instead.
 *
 * The separate "no receiving channel" bar needs the channel list from
 * `domain.list`, which lands with the domains page (task 05); it is deliberately
 * not stubbed here, because a bar that can never fire is worse than no bar.
 */
defineProps<{
  configured: boolean
}>()

const emit = defineEmits<{
  (event: 'configure'): void
}>()
</script>

<template>
  <section class="inbox" aria-labelledby="inbox-title">
    <header class="head">
      <h2 id="inbox-title">收件箱</h2>
      <button type="button" class="link" @click="emit('configure')">凭据设置</button>
    </header>

    <div v-if="!configured" class="guide" role="status" data-testid="guide-credentials">
      <span>还没有配置 API Key，收件不会开始。</span>
      <button type="button" class="action" @click="emit('configure')">去配置</button>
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
