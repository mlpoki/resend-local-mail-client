<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { describeFailure } from '../lib/api'
import { useCredentials } from '../stores/credentials'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'saved'): void
  (event: 'cleared'): void
}>()

const credentials = useCredentials()
const apiKey = ref('')
const submitting = ref(false)
const clearing = ref(false)
const confirmingClear = ref(false)
const errorMessage = ref<string | null>(null)
const successMessage = ref<string | null>(null)
let closeTimer: ReturnType<typeof setTimeout> | null = null

function clearCloseTimer(): void {
  if (closeTimer !== null) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}

function resetState(): void {
  clearCloseTimer()
  apiKey.value = ''
  errorMessage.value = null
  successMessage.value = null
  confirmingClear.value = false
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) resetState()
  },
)

function requestClose(): void {
  if (submitting.value || clearing.value) return
  resetState()
  emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    requestClose()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  clearCloseTimer()
  window.removeEventListener('keydown', onKeydown)
})

async function submit(): Promise<void> {
  if (submitting.value || clearing.value) return
  clearCloseTimer()
  errorMessage.value = null
  successMessage.value = null

  const candidate = apiKey.value.trim()
  if (candidate.length === 0) {
    errorMessage.value = '请先粘贴 Resend API Key。'
    return
  }

  submitting.value = true
  try {
    await credentials.save(candidate)
    apiKey.value = ''
    confirmingClear.value = false
    successMessage.value = 'API Key 验证通过并已保存。'
    closeTimer = setTimeout(() => {
      closeTimer = null
      successMessage.value = null
      emit('saved')
    }, 450)
  } catch (error) {
    errorMessage.value = describeFailure(error)
  } finally {
    submitting.value = false
  }
}

async function confirmClear(): Promise<void> {
  if (submitting.value || clearing.value) return
  errorMessage.value = null
  clearing.value = true
  try {
    await credentials.clear()
    resetState()
    emit('cleared')
  } catch (error) {
    errorMessage.value = describeFailure(error)
  } finally {
    clearing.value = false
  }
}
</script>

<template>
  <Transition name="m3-dialog">
    <div
      v-if="open"
      class="modal-backdrop"
      role="presentation"
      data-testid="credential-modal"
      @click.self="requestClose"
    >
      <section
        class="modal-card m3-dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="credential-modal-title"
      >
        <header class="modal-head">
          <div class="modal-title-wrap">
            <span class="modal-badge"><AppIcon name="key" /></span>
            <div>
              <h2 id="credential-modal-title">凭据管理</h2>
              <p class="modal-subtitle">API Key 已通过 Windows 系统密钥保护加密保存在本机。</p>
            </div>
          </div>
          <button
            type="button"
            class="close-btn m3-button m3-button--text"
            aria-label="关闭凭据管理"
            data-testid="credential-modal-close"
            :disabled="submitting || clearing"
            @click="requestClose"
          >
            <AppIcon name="close" />
          </button>
        </header>

        <form class="modal-body" novalidate @submit.prevent="submit">
          <label class="field" for="credential-modal-key">更换 / 重新验证 API Key</label>
          <input
            id="credential-modal-key"
            v-model="apiKey"
            class="input m3-input m3-mono"
            type="password"
            autocomplete="off"
            spellcheck="false"
            placeholder="re_..."
            data-testid="credential-modal-input"
            :disabled="submitting || clearing"
            :aria-invalid="errorMessage !== null"
          />
          <p class="hint">提交时会先向 Resend 验证权限与连通性，通过后再覆盖本机保存的密钥。</p>

          <p
            v-if="errorMessage !== null"
            class="error m3-fade-in"
            role="alert"
            data-testid="credential-modal-error"
          >
            {{ errorMessage }}
          </p>

          <p
            v-if="successMessage !== null"
            class="success m3-fade-in"
            role="status"
            data-testid="credential-modal-success"
          >
            {{ successMessage }}
          </p>

          <div class="modal-actions">
            <button
              type="button"
              class="m3-button m3-button--text"
              data-testid="credential-modal-cancel"
              :disabled="submitting || clearing"
              @click="requestClose"
            >
              取消
            </button>
            <button
              type="submit"
              class="m3-button m3-button--filled"
              data-testid="credential-modal-save"
              :disabled="submitting || clearing"
            >
              {{ submitting ? '正在验证…' : '验证并保存' }}
            </button>
          </div>
        </form>

        <footer class="danger-zone">
          <div v-if="!confirmingClear" class="danger-row">
            <div class="danger-copy">
              <strong>清除已保存凭据</strong>
              <span>清除后将停止后台同步并回到初始引导页。</span>
            </div>
            <button
              type="button"
              class="m3-button m3-button--danger"
              data-testid="credential-modal-clear-trigger"
              :disabled="submitting || clearing"
              @click="confirmingClear = true"
            >
              清除已保存凭据
            </button>
          </div>

          <div v-else class="danger-confirm m3-fade-in">
            <span>确认清除本机保存的 API Key 吗？本地已归档邮件不会删除。</span>
            <div class="danger-confirm-actions">
              <button
                type="button"
                class="m3-button m3-button--text"
                :disabled="clearing"
                @click="confirmingClear = false"
              >
                取消
              </button>
              <button
                type="button"
                class="m3-button m3-button--danger"
                data-testid="credential-modal-clear-confirm"
                :disabled="clearing"
                @click="confirmClear"
              >
                {{ clearing ? '正在清除…' : '确认清除' }}
              </button>
            </div>
          </div>
        </footer>
      </section>
    </div>
  </Transition>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(12, 16, 24, 0.44);
  backdrop-filter: blur(8px);
}

.modal-card {
  width: min(100%, 490px);
  padding: 22px 24px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-workspace);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, none);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.24);
}

.modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.modal-title-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.modal-badge {
  display: grid;
  place-items: center;
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: var(--md-radius-input);
  background: var(--md-primary-container);
  color: var(--md-on-primary-container);
}

h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}

.modal-subtitle {
  margin: 2px 0 0;
  color: var(--md-text-secondary);
  font-size: 12px;
}

.close-btn {
  width: 34px;
  min-height: 34px;
  padding: 0;
  color: var(--md-text-muted);
}

.modal-body {
  margin-top: 18px;
}

.field {
  display: block;
  margin-bottom: 6px;
  font-weight: 650;
}

.input {
  width: 100%;
}

.hint {
  margin: 6px 0 0;
  color: var(--md-text-muted);
  font-size: 12px;
}

.error {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}

.success {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-success-bg);
  color: var(--md-success-text);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.danger-zone {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--md-hairline);
}

.danger-row,
.danger-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.danger-copy {
  display: grid;
  gap: 2px;
  font-size: 12px;
}

.danger-copy span {
  color: var(--md-text-muted);
}

.danger-confirm {
  padding: 10px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
  font-size: 12px;
}

.danger-confirm-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
</style>
