<script setup lang="ts">
import { computed, ref } from 'vue'
import CredentialBanner from './components/CredentialBanner.vue'
import InboxPane from './components/InboxPane.vue'
import Onboarding from './pages/Onboarding.vue'
import { useCredentials } from './stores/credentials'

/**
 * Application root.
 *
 * A11 owns both branches: no usable credential → onboarding; any later launch →
 * straight into the shell. The second branch is how "still configured after a
 * restart" is observed from the UI.
 *
 * The credential form is never a hard gate. The spec requires "未配置时主界面不
 * 阻塞", so the user can decline setup and work in the shell; the inbox then
 * shows a guide bar instead of pretending there is no mail.
 */
const credentials = useCredentials()

/** Set when the user declines setup: they are in the shell, without a key. */
const skippedSetup = ref(false)

const showOnboarding = computed(
  () => !credentials.loading.value && !credentials.configured.value && !skippedSetup.value,
)

function onConfigured(): void {
  skippedSetup.value = false
}

function onSkip(): void {
  skippedSetup.value = true
}

/** Re-opens the only credential surface this task builds. */
function openCredentialSetup(): void {
  skippedSetup.value = false
}
</script>

<template>
  <div v-if="credentials.loading.value" class="booting" aria-live="polite">正在启动…</div>

  <Onboarding v-else-if="showOnboarding" @configured="onConfigured" @skip="onSkip" />

  <main v-else class="shell">
    <header class="masthead">
      <div>
        <p class="eyebrow">Resend Local Mail</p>
        <h1>本地邮件工作台</h1>
      </div>
      <span class="status" :data-configured="credentials.configured.value">
        {{ credentials.configured.value ? '凭据已配置' : '凭据未配置' }}
      </span>
    </header>

    <!-- Runtime invalidation: the Key was accepted once but is no longer usable. -->
    <CredentialBanner />

    <InboxPane :configured="credentials.configured.value" @configure="openCredentialSetup" />
  </main>
</template>

<style scoped>
.booting {
  display: grid;
  place-items: center;
  min-height: 100vh;
  color: #5a6b8c;
  font-size: 14px;
}

.shell {
  max-width: 880px;
  margin: 0 auto;
  padding: 48px 40px;
  color: #1d2330;
}

.masthead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 28px;
}

.eyebrow {
  margin: 0 0 6px;
  color: #5a6b8c;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: 28px;
  font-weight: 600;
}

.status {
  flex: none;
  margin-top: 6px;
  padding: 5px 12px;
  border: 1px solid #d8dfeb;
  border-radius: 999px;
  background: #ffffff;
  color: #5a6b8c;
  font-size: 12px;
}

.status[data-configured='true'] {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}
</style>
