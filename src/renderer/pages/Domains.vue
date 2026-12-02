<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { describeCode } from '../lib/api'
import { useDomains } from '../stores/domains'
import {
  deleteConfirmationText,
  describeStatus,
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
 *  3. **A destructive action asks twice.** `delete` is the only one today: its
 *     button opens a confirmation panel that names the consequence, and the
 *     panel's own confirm button is deliberately disabled until the removal
 *     channel exists (`docs/v1-scope.md` §5 has no `domain.remove`).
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
    // Open the domain the store just returned, so the DNS rows it came with are
    // on screen — this is what "创建域名后立刻出现 DNS 行" means in practice.
    expandedId.value = outcome.domain?.id ?? null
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
  pendingDelete.value = domain
}

function cancelDelete(): void {
  pendingDelete.value = null
}
</script>

<template>
  <section class="domains m3-management" aria-labelledby="domains-title">
    <header class="head m3-page-head">
      <div>
        <h2 id="domains-title">域名</h2>
        <p class="hint">
          这里的域名是 Resend 服务端域名的本地镜像。DNS 记录由 Resend 给出，本应用不会自动修改 DNS。
        </p>
      </div>
      <button type="button" class="link m3-button" :disabled="store.loading.value" @click="store.refresh()">
        {{ store.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <!-- Read failure: keep the last good list, say what happened. -->
    <p v-if="store.error.value !== null" class="error m3-fade-in" role="alert" data-testid="domain-error">
      {{ describeCode(store.error.value.code) }}
      <button
        v-if="store.error.value.code === 'AUTH_INVALID'"
        type="button"
        class="inline-link m3-button m3-button--text"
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
          class="input m3-input m3-mono"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="example.com"
          :disabled="creating"
          :aria-invalid="store.createError.value !== null"
        />
        <button type="submit" class="primary m3-button m3-button--filled" :disabled="creating || domainName.trim().length === 0">
          {{ creating ? '创建中…' : '创建' }}
        </button>
      </div>
      <p class="hint">
        创建时会同时开启发送与收件（Receiving），这样 MX 记录会立刻出现在下方。
      </p>
      <!-- A-10: a rejected name shows Resend own words, not a paraphrase. -->
      <p v-if="store.createError.value !== null" class="error m3-fade-in" role="alert" data-testid="create-error">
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
          <button type="button" class="row-title" :aria-expanded="expandedId === domain.id" @click="toggle(domain)">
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
              class="action m3-button"
              :disabled="store.verifyingId.value === domain.id"
              data-testid="verify-button"
              @click="verify(domain)"
            >
              {{ store.verifyingId.value === domain.id ? '验证中…' : '立即验证' }}
            </button>
            <button
              type="button"
              class="action danger m3-button m3-button--danger"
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
          v-if="store.verifyErrorFor(domain.id) !== null"
          class="error m3-fade-in"
          role="alert"
          data-testid="verify-error"
        >
          {{ store.verifyErrorFor(domain.id) }}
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
        <div v-if="expandedId === domain.id" class="records m3-fade-in" data-testid="dns-table">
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
    <div v-if="pendingDelete !== null" class="confirm m3-fade-in" role="alertdialog" data-testid="delete-confirm">
      <p class="confirm-text">{{ deleteConfirmationText(pendingDelete) }}</p>
      <div class="confirm-actions">
        <button type="button" class="secondary m3-button m3-button--text" data-testid="delete-cancel" @click="cancelDelete">
          取消
        </button>
        <button type="button" class="danger m3-button m3-button--danger" data-testid="delete-confirmed" disabled>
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
.create-row { display: flex; align-items: center; gap: 10px; }
.create-row .input { flex: 1; }
.row-title {
  padding: 4px 8px;
  border: 0;
  border-radius: var(--md-radius-input);
  background: transparent;
  cursor: pointer;
}
.row-title:hover, .row-title[aria-expanded='true'] { background: var(--md-surface-container-low); }

.notice {
  margin: 8px 0 0;
  padding: 8px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
  font-size: 13px;
}

.records {
  margin-top: 12px;
  padding: 12px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container-low);
  overflow-x: auto;
}
.records table { width: 100%; border-collapse: collapse; font-size: 12px; }
.records caption { padding: 0 0 8px; text-align: start; font-weight: 650; }
.records thead { background: var(--md-surface-container); }
.records th, .records td { padding: 8px; text-align: start; vertical-align: top; }
.records td { border-top: 1px solid var(--md-hairline); }
.records th:first-child { border-start-start-radius: 8px; }
.records th:last-child { border-start-end-radius: 8px; }
.records th, .records td[data-tone] { white-space: nowrap; }
.records td[data-tone='ok'] { color: var(--md-success-text); }
.records td[data-tone='waiting'] { color: var(--md-warning-text); }
.mono { font-family: var(--font-mono); overflow-wrap: anywhere; }
.value { max-width: 390px; }

.confirm {
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: var(--md-radius-panel);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}
.confirm-text { margin: 0 0 8px; font-weight: 650; overflow-wrap: anywhere; }
.confirm-actions { display: flex; gap: 8px; }
.confirm-actions button { color: inherit; }
</style>
