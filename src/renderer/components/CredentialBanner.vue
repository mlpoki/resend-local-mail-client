<script setup lang="ts">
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
    class="banner"
    role="alert"
    data-testid="credential-banner"
    :data-code="alert.code"
  >
    <div class="text">
      <strong>{{ alert.code === 'AUTH_INVALID' ? 'API Key 已失效' : 'API Key 权限不足' }}</strong>
      <p>{{ describeCode(alert.code) }}</p>
    </div>
    <button type="button" class="dismiss" @click="dismiss">知道了</button>
  </div>
</template>

<style scoped>
.banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
  padding: 14px 18px;
  border: 1px solid #f3c0bb;
  border-radius: 10px;
  background: #fdecea;
  color: #a3342b;
}

.text strong {
  font-size: 14px;
  font-weight: 600;
}

.text p {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: #98302a;
}

.dismiss {
  flex: none;
  border: 1px solid #e3a9a4;
  border-radius: 7px;
  padding: 6px 14px;
  background: #ffffff;
  color: #a3342b;
  font-size: 13px;
  cursor: pointer;
}
</style>
