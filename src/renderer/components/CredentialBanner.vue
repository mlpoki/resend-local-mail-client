<script setup lang="ts">
import AppIcon from './AppIcon.vue'
import { describeCode } from '../lib/api'
import { useRuntimeAlert } from '../stores/runtime-alert'

/**
 * Runtime credential banner (A-11: "运行期 Key 失效显示横幅").
 *
 * Distinct from the onboarding inline error: that one is a form validation
 * result, this one says the account stopped working while the app was in use.
 */
const { alert, dismiss } = useRuntimeAlert()
</script>

<template>
  <div
    v-if="alert !== null"
    class="banner m3-fade-in"
    role="alert"
    data-testid="credential-banner"
    :data-code="alert.code"
  >
    <AppIcon name="warning" />
    <div class="text">
      <strong>{{ alert.code === 'AUTH_INVALID' ? 'API Key 已失效' : 'API Key 权限不足' }}</strong>
      <p>{{ describeCode(alert.code) }}</p>
    </div>
    <button type="button" class="dismiss m3-button m3-button--text" @click="dismiss">知道了</button>
  </div>
</template>

<style scoped>
.banner {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
  padding: 12px 16px;
  border-radius: var(--md-radius-panel);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}

.text { flex: 1; }
.text p { margin: 2px 0 0; font-size: 13px; }
.dismiss { flex: none; color: inherit; }
</style>
