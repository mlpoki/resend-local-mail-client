<script setup lang="ts">
import { ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import { describeFailure } from '../lib/api'
import { useCredentials } from '../stores/credentials'

/**
 * First-launch credential entry (implementation spec A-11).
 *
 * The key is typed here, sent once over `credential.set`, and cleared from the
 * local ref immediately after. Verification, the "is it configured" flag and
 * every error code live in the main process; this component only turns the
 * outcome into copy.
 */
const emit = defineEmits<{
  (event: 'configured'): void
  (event: 'skip'): void
}>()

const credentials = useCredentials()
const apiKey = ref('')
const submitting = ref(false)
const errorMessage = ref<string | null>(null)

async function submit(): Promise<void> {
  if (submitting.value) return
  errorMessage.value = null

  const candidate = apiKey.value.trim()
  if (candidate.length === 0) {
    errorMessage.value = '请先粘贴 Resend API Key。'
    return
  }

  submitting.value = true
  try {
    await credentials.save(candidate)
    // Drop the secret from renderer memory as soon as it is stored.
    apiKey.value = ''
    emit('configured')
  } catch (error) {
    errorMessage.value = describeFailure(error)
  } finally {
    submitting.value = false
  }
}

/** Lets the user into the shell without a key; the inbox shows a guide bar. */
function skip(): void {
  apiKey.value = ''
  errorMessage.value = null
  emit('skip')
}
</script>

<template>
  <main class="onboarding" aria-labelledby="onboarding-title">
    <div class="brand"><AppIcon name="mail" /> Resend Local Mail</div>
    <form class="card m3-workspace" novalidate @submit.prevent="submit">
      <h1 id="onboarding-title">连接你的 Resend 账户</h1>
      <p class="lede">
        粘贴一个 Resend API Key。它交给 Windows 的密钥保护（DPAPI）保存，只留在主进程，
        不会进入数据库、日志或这个页面。
      </p>

      <label class="field" for="api-key">Resend API Key</label>
      <input
        id="api-key"
        v-model="apiKey"
        class="input m3-input m3-mono"
        type="password"
        autocomplete="off"
        spellcheck="false"
        placeholder="re_..."
        :disabled="submitting"
        :aria-invalid="errorMessage !== null"
        aria-describedby="api-key-hint"
      />
      <p id="api-key-hint" class="hint">
        在 Resend 控制台 <code>API Keys</code> 页面创建，需要 Domains 读取权限。
      </p>

      <p v-if="errorMessage !== null" class="error m3-fade-in" role="alert" data-testid="onboarding-error">
        {{ errorMessage }}
      </p>

      <div class="actions">
        <button type="submit" class="primary m3-button m3-button--filled" :disabled="submitting">
          {{ submitting ? '正在验证…' : '验证并保存' }}
        </button>
        <button type="button" class="secondary m3-button m3-button--text" :disabled="submitting" @click="skip">
          稍后再说
        </button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.onboarding {
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 24px;
  min-height: 100vh;
  padding: 60px 20px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--md-text-primary);
  font-size: 16px;
  font-weight: 650;
}
.brand .app-icon {
  box-sizing: content-box;
  padding: 8px;
  border-radius: var(--md-radius-input);
  background: var(--md-primary);
  color: var(--md-on-primary);
}
.card { width: min(100%, 510px); padding: 30px; }
h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.3; font-weight: 650; }
.lede { margin: 0 0 20px; color: var(--md-text-secondary); }
.field { display: block; margin-bottom: 6px; font-weight: 650; }
.input { width: 100%; }
.hint { margin: 6px 0 0; color: var(--md-text-muted); font-size: 13px; }
.actions { display: flex; align-items: center; gap: 8px; margin-top: 18px; }
.error {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}
</style>
