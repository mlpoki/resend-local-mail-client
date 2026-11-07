<script setup lang="ts">
import { computed, ref } from 'vue'
import InboxPane from './components/InboxPane.vue'
import Onboarding from './pages/Onboarding.vue'
import { useCredentials } from './stores/credentials'

/**
 * Application root.
 *
 * A11 owns both branches: no usable credential → onboarding (with an explicit
 * way past it), any later launch → straight into the shell. The second branch
 * is how "still configured after a restart" is observed from the UI.
 */
const credentials = useCredentials()

/** Set when the user skips setup: they are in the app, without a key. */
const skippedSetup = ref(false)

const showOnboarding = computed(
  () => !credentials.loading.value && !credentials.configured.value && !skippedSetup.value,
)

// Until A11's domain work lands there is no reliable channel count, so this
// stays `true` and the guide bar is driven by the credential state alone.
const hasReceivingChannel = ref(true)

function onConfigured(): void {
  skippedSetup.value = false
}

function onSkip(): void {
  skippedSetup.value = true
}

function openCredentialSetup(): void {
  // Re-showing onboarding is the only credential surface in this task; the
  // dedicated settings page arrives with the domain work.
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

    <InboxPane
      :configured="credentials.configured.value"
      :has-receiving-channel="hasReceivingChannel"
      @configure="openCredentialSetup"
      @configure-domain="openCredentialSetup"
    />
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
