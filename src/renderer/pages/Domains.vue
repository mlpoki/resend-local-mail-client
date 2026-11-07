<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { describeCode } from '../lib/api'
import { useDomains } from '../stores/domains'
import {
  deleteConfirmationText,
  describeStatus,
  isDeleteConfirmationRequired,
  receivingNotice,
  recordRowsOf,
  statusTone,
} from './domain-view'
import type { Domain } from '../../shared/schemas/domain-types'

/**
 * Domain management page (A-10).
 *
 * The page is a rendering of decisions that live in `domain-view.ts`, so every
 * "what does the user see" rule is unit-tested there. What stays here is layout
 * and the interaction sequence.
 *
 * Three things are deliberate:
 *
 *  1. **No DNS value is written in this file.** Every record shown comes from
 *     `domain.records`, i.e. Resend's own snapshot. The measured fact behind that
 *     rule: with receiving disabled Resend returns no Receiving MX at all, so the
 *     page must explain rather than fill in a plausible host.
 *  2. **A receiving-disabled domain says so loudly.** It must never be presented
 *     as "you have a channel, there is just no mail" — that is the failure mode
 *     `docs/v1-scope.md` §9 and A-10 both call out.
 *  3. **A destructive action asks twice.** `delete` is the only one today, and the
 *     confirmation names the consequence.
 */
const emit = defineEmits<{
  (event: 'configure-credentials'): void
}>()

const store = useDomains()
const domainName = ref('')
const creating = ref(false)
const expandedId = ref<string | null>(null)
const pendingDelete = ref<Domain | null>(null)

const rows = computed(() => store.domains.value)

onMounted(() => {
  void store.refresh()
})

async function submitCreate(): Promise<void> {
  if (creating.value) return
  const candidate = domainName.value.trim()
  if (candidate.length === 0) return

  creating.value = true
  const outcome = await store.create(candidate)
  creating.value = false
  if (outcome.ok) {
    domainName.value = ''
    // Open the new domain so the DNS rows it just returned are on screen — this
    // is what "创建域名后立刻出现 DNS 行" means in practice.
    const created = store.domains.value.find(
      (domain) => domain.name === candidate.toLowerCase(),
    )
    expandedId.value = created?.id ?? null
  }
}

async function verify(domain: Domain): Promise<void> {
  await store.verify(domain.id)
}

function toggle(domain: Domain): void {
  expandedId.value = expandedId.value === domain.id ? null : domain.id
}

/**
 * Starts a destructive action.
 *
 * Kept as a separate step so the button that performs the delete is only
 * reachable after the confirmation, and so the confirmation is a real panel
 * rather than a browser `confirm()` the renderer cannot style or test.
 */
function requestDelete(domain: Domain): void {
  if (!isDeleteConfirmationRequired('delete')) return
  pendingDelete.value = domain
}

function cancelDelete(): void {
  pendingDelete.value = null
}
</script>

<template>
  <section class="domains" aria-labelledby="domains-title">
    <header class="head">
      <div>
        <h2 id="domains-title">域名</h2>
        <p class="hint">
          这里的域名是 Resend 服务端域名的本地镜像。DNS 记录由 Resend 给出，本应用不会自动修改 DNS。
        </p>
      </div>
      <button type="button" class="link" :disabled="store.loading.value" @click="store.refresh()">
        {{ store.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <!-- Read failure: keep the last good list, say what happened. -->
    <p v-if="store.error.value !== null" class="error" role="alert" data-testid="domain-error">
      {{ describeCode(store.error.value.code) }}
      <button
        v-if="store.error.value.code === 'AUTH_INVALID'"
        type="button"
        class="inline-link"
        @click="emit('configure-credentials')"
      >
        去填 Key
      </button>
    </p>

    <!-- Create -->
    <form class="create" novalidate @submit.prevent="submitCreate">
      <label class="field" for="domain-name">添加域名</label>
      <div class="create-row">
        <input
          id="domain-name"
          v-model="domainName"
          class="input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="example.com"
          :disabled="creating"
          :aria-invalid="store.createError.value !== null"
        />
        <button type="submit" class="primary" :disabled="creating || domainName.trim().length === 0">
          {{ creating ? '创建中…' : '创建' }}
        </button>
      </div>
      <p class="hint">
        创建时会同时开启发送与收件（Receiving），这样 MX 记录会立刻出现在下方。
      </p>
      <!-- A-10: a rejected name shows Resend own words, not a paraphrase. -->
      <p v-if="store.createError.value !== null" class="error" role="alert" data-testid="create-error">
        {{ store.createError.value }}
      </p>
    </form>

    <!-- Empty state -->
    <div v-if="store.loaded.value && rows.length === 0" class="empty" data-testid="domains-empty">
      <p class="empty-title">还没有域名</p>
      <p class="empty-note">在上面填一个，或者到 Resend 控制台添加后再回来刷新。</p>
    </div>

    <!-- List -->
    <ul v-else class="list">
      <li v-for="domain in rows" :key="domain.id" class="row" :data-domain="domain.name">
        <div class="row-head">
          <button type="button" class="row-title" @click="toggle(domain)">
            <span class="name">{{ domain.name }}</span>
            <span class="badge" :data-tone="statusTone(domain.status)">
              {{ describeStatus(domain.status) }}
            </span>
          </button>

          <div class="row-actions">
            <span v-if="domain.canSend" class="cap" data-cap="send">可发送</span>
            <span v-else class="cap cap-off" data-cap="send-off">不可发送</span>
            <span v-if="domain.canReceive" class="cap" data-cap="receive">可收件</span>
            <span v-else class="cap cap-off" data-cap="receive-off">未开启收件</span>

            <button
              type="button"
              class="action"
              :disabled="store.verifyingId.value === domain.id"
              data-testid="verify-button"
              @click="verify(domain)"
            >
              {{ store.verifyingId.value === domain.id ? '验证中…' : '立即验证' }}
            </button>
            <button
              type="button"
              class="action danger"
              data-testid="delete-button"
              @click="requestDelete(domain)"
            >
              删除
            </button>
          </div>
        </div>

        <p class="meta">
          <span v-if="domain.region !== null">区域 {{ domain.region }}</span>
          <span v-if="domain.rawStatus !== null">Resend 状态 <code>{{ domain.rawStatus }}</code></span>
          <span v-if="domain.lastCheckedAt !== null">上次检查 {{ domain.lastCheckedAt }}</span>
        </p>

        <!-- Verification failure: Resend's own words, verbatim. -->
        <p
          v-if="store.verifyError.value !== null && store.verifyingId.value === null && expandedId === domain.id"
          class="error"
          role="alert"
          data-testid="verify-error"
        >
          {{ store.verifyError.value }}
        </p>

        <!-- Receiving off: explain and point at Resend; never "no mail". -->
        <p
          v-if="receivingNotice(domain) !== null"
          class="notice"
          data-testid="receiving-notice"
        >
          {{ receivingNotice(domain)?.text }}
        </p>

        <!-- DNS table, rendered only from the snapshot. -->
        <div v-if="expandedId === domain.id" class="records" data-testid="dns-table">
          <p v-if="domain.records === null" class="hint" data-testid="records-unknown">
            这次刷新没有带 DNS 记录（列表接口不返回）。点「立即验证」重新读取。
          </p>
          <table v-else-if="recordRowsOf(domain).length > 0">
            <caption>在 DNS 服务商处添加以下记录</caption>
            <thead>
              <tr>
                <th scope="col">记录</th>
                <th scope="col">类型</th>
                <th scope="col">名称 / 主机</th>
                <th scope="col">值</th>
                <th scope="col">优先级</th>
                <th scope="col">TTL</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in recordRowsOf(domain)" :key="row.key">
                <td>{{ row.kind }}</td>
                <td><code>{{ row.type }}</code></td>
                <td class="mono">{{ row.name }}</td>
                <td class="mono value">{{ row.value }}</td>
                <td>{{ row.priority }}</td>
                <td>{{ row.ttl }}</td>
                <td :data-tone="row.status === 'verified' ? 'ok' : 'waiting'">{{ row.status }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="hint" data-testid="records-empty">Resend 没有为这个域名返回任何 DNS 记录。</p>
        </div>
      </li>
    </ul>

    <!-- Destructive confirmation -->
    <div v-if="pendingDelete !== null" class="confirm" role="alertdialog" data-testid="delete-confirm">
      <p class="confirm-text">{{ deleteConfirmationText(pendingDelete) }}</p>
      <div class="confirm-actions">
        <button type="button" class="secondary" data-testid="delete-cancel" @click="cancelDelete">
          取消
        </button>
        <button type="button" class="danger" data-testid="delete-confirmed" disabled>
          确认删除（本版本暂不提供）
        </button>
      </div>
      <p class="hint">
        V1 不提供删除域名通道：删除会影响本地发件身份与历史邮件。请到 Resend 控制台删除后回来刷新。
      </p>
    </div>
  </section>
</template>

<style scoped>
.domains {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 22px 24px;
  color: #1d2330;
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.hint {
  margin: 6px 0 0;
  color: #6b788f;
  font-size: 12px;
  line-height: 1.7;
}

.link {
  flex: none;
  border: 0;
  background: none;
  padding: 0;
  color: #4c7ce0;
  font-size: 13px;
  cursor: pointer;
}

.inline-link {
  border: 0;
  background: none;
  padding: 0 0 0 6px;
  color: inherit;
  font-size: inherit;
  text-decoration: underline;
  cursor: pointer;
}

.create {
  margin-top: 20px;
  padding: 16px 18px;
  border: 1px solid #e3e8f1;
  border-radius: 10px;
  background: #fbfcfe;
}

.field {
  display: block;
  margin-bottom: 8px;
  font-size: 13px;
  font-weight: 600;
  color: #3a465c;
}

.create-row {
  display: flex;
  gap: 10px;
}

.input {
  flex: 1;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid #c6d0e0;
  border-radius: 8px;
  font-size: 14px;
  background: #ffffff;
}

.input[aria-invalid='true'] {
  border-color: #d1483f;
}

button {
  border-radius: 8px;
  font-size: 13px;
  cursor: pointer;
}

button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.primary {
  flex: none;
  padding: 9px 18px;
  border: 1px solid #3a63bd;
  background: #4c7ce0;
  color: #ffffff;
  font-weight: 600;
}

.secondary {
  padding: 8px 16px;
  border: 1px solid #c6d0e0;
  background: #ffffff;
  color: #3a465c;
}

.error {
  margin: 12px 0 0;
  padding: 10px 14px;
  border: 1px solid #f3c0bb;
  border-radius: 8px;
  background: #fdecea;
  color: #a3342b;
  font-size: 13px;
  line-height: 1.6;
}

.notice {
  margin: 12px 0 0;
  padding: 10px 14px;
  border: 1px solid #f1d9a8;
  border-radius: 8px;
  background: #fff8e8;
  color: #7a5a15;
  font-size: 13px;
  line-height: 1.7;
}

.empty {
  margin-top: 24px;
  padding: 34px 20px;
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

.list {
  list-style: none;
  margin: 20px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.row {
  border: 1px solid #e3e8f1;
  border-radius: 10px;
  padding: 14px 16px;
}

.row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.row-title {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 0;
  background: none;
  padding: 0;
  cursor: pointer;
}

.name {
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  font-size: 14px;
  font-weight: 600;
  color: #1d2330;
}

.badge,
.cap {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid #d8dfeb;
  background: #ffffff;
  font-size: 11px;
  color: #5a6b8c;
}

.badge[data-tone='ok'],
td[data-tone='ok'] {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}

.badge[data-tone='waiting'],
td[data-tone='waiting'] {
  border-color: #f1d9a8;
  background: #fff8e8;
  color: #7a5a15;
}

.badge[data-tone='danger'] {
  border-color: #f3c0bb;
  background: #fdecea;
  color: #a3342b;
}

.cap {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}

.cap-off {
  border-color: #f1d9a8;
  background: #fff8e8;
  color: #7a5a15;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.action {
  padding: 6px 12px;
  border: 1px solid #c6d0e0;
  background: #ffffff;
  color: #3a465c;
}

.action.danger {
  border-color: #e3a9a4;
  color: #a3342b;
}

.meta {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  margin: 10px 0 0;
  font-size: 12px;
  color: #7d889c;
}

.records {
  margin-top: 14px;
  overflow-x: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

caption {
  text-align: left;
  padding-bottom: 8px;
  color: #5a6b8c;
  font-size: 12px;
}

th,
td {
  border: 1px solid #e8edf5;
  padding: 7px 9px;
  text-align: left;
  vertical-align: top;
}

th {
  background: #f6f8fc;
  font-weight: 600;
  color: #46536a;
}

.mono {
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  word-break: break-all;
}

.value {
  max-width: 320px;
}

.confirm {
  margin-top: 20px;
  padding: 16px 18px;
  border: 1px solid #e3a9a4;
  border-radius: 10px;
  background: #fdf4f3;
}

.confirm-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.7;
  color: #8d2f27;
}

.confirm-actions {
  display: flex;
  gap: 10px;
  margin-top: 14px;
}

.danger {
  padding: 8px 16px;
  border: 1px solid #d1483f;
  background: #d1483f;
  color: #ffffff;
}
</style>
