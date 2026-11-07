<script setup lang="ts">
import { ref } from 'vue'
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
    <form class="card" novalidate @submit.prevent="submit">
      <p class="eyebrow">首次启动</p>
      <h1 id="onboarding-title">连接你的 Resend 账户</h1>
      <p class="lede">
        粘贴一个 Resend API Key。它交给 Windows 的密钥保护（DPAPI）保存，只留在主进程，
        不会进入数据库、日志或这个页面。
      </p>

      <label class="field" for="api-key">Resend API Key</label>
      <input
        id="api-key"
        v-model="apiKey"
        class="input"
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

      <p v-if="errorMessage !== null" class="error" role="alert" data-testid="onboarding-error">
        {{ errorMessage }}
      </p>

      <div class="actions">
        <button type="submit" class="primary" :disabled="submitting">
          {{ submitting ? '正在验证…' : '验证并保存' }}
        </button>
        <button type="button" class="secondary" :disabled="submitting" @click="skip">
          稍后再说
        </button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.onboarding {
  display: grid;
  place-items: center;
  min-height: 100vh;
  padding: 40px 24px;
  background: #f6f7fb;
  color: #1d2330;
}

.card {
  width: min(560px, 100%);
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 14px;
  padding: 36px 40px;
  box-shadow: 0 1px 0 #e7ecf4;
}

.eyebrow {
  margin: 0 0 8px;
  color: #5a6b8c;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
}

.lede {
  margin: 12px 0 28px;
  color: #4b566b;
  font-size: 14px;
  line-height: 1.7;
}

.field {
  display: block;
  margin-bottom: 8px;
  font-size: 13px;
  font-weight: 600;
  color: #3a465c;
}

.input {
  width: 100%;
  box-sizing: border-box;
  padding: 11px 14px;
  border: 1px solid #c6d0e0;
  border-radius: 8px;
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  font-size: 14px;
  background: #fbfcfe;
}

.input:focus {
  outline: 2px solid #4c7ce0;
  outline-offset: 1px;
  border-color: #4c7ce0;
}

.input[aria-invalid='true'] {
  border-color: #d1483f;
}

.hint {
  margin: 8px 0 0;
  color: #6b788f;
  font-size: 12px;
  line-height: 1.6;
}

.error {
  margin: 16px 0 0;
  padding: 10px 14px;
  border-radius: 8px;
  background: #fdecea;
  border: 1px solid #f3c0bb;
  color: #a3342b;
  font-size: 13px;
  line-height: 1.6;
}

.actions {
  display: flex;
  gap: 12px;
  margin-top: 28px;
}

button {
  border-radius: 8px;
  padding: 10px 20px;
  font-size: 14px;
  cursor: pointer;
}

button:disabled {
  cursor: progress;
  opacity: 0.6;
}

.primary {
  border: 1px solid #3a63bd;
  background: #4c7ce0;
  color: #ffffff;
  font-weight: 600;
}

.secondary {
  border: 1px solid #c6d0e0;
  background: #ffffff;
  color: #3a465c;
}

code {
  background: #f0f4fa;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 12px;
}
</style>
