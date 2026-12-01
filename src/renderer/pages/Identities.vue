<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { describeCode } from '../lib/api'
import { useDomains } from '../stores/domains'
import { useIdentities } from '../stores/identities'
import {
  addressWarning,
  domainOfAddress,
  editDirty,
  emptyStateText,
  identityBadge,
  isSelectableAsFrom,
  replyToLabel,
  senderLabel,
  unusableHint,
} from './identity-view'
import type { SenderIdentity } from '../../shared/schemas/identity-types'

/**
 * Sender identities (C-02).
 *
 * Every "what does the user see" rule lives in `identity-view.ts`, so this file is
 * layout and the interaction sequence. Three things are deliberate here and each is
 * the visible half of a C-01/C-02 rule:
 *
 *  1. **The address field is absent from the edit form.** C-01 says the address
 *     cannot change ("改地址等同于新建身份"), and §6.4 gives the alternative. Rather
 *     than render a disabled input — which invites the user to try — the form shows
 *     the address as text with a one-line explanation and an "新建" shortcut. A
 *     disabled field that silently refuses an edit is how a user concludes the app is
 *     broken.
 *  2. **An unusable identity is listed, greyed, and its From control is disabled.**
 *     C-02's checkbox in two halves. The hint names the reason, so the disabled
 *     control is not a dead end.
 *  3. **The create form previews the consequence.** Typing an address under an
 *     unverified domain is allowed (C-01 saves it) and produces an unusable identity;
 *     saying so while typing is cheaper than discovering it after.
 *
 * The page also owns the domains store read, because `addressWarning` and the empty
 * state both need to know which domains exist. It reads the store rather than calling
 * the channel again: `/domains` already refreshed it, and a second refresh here would
 * fight it for the same `loading` flag.
 */
const emit = defineEmits<{
  (event: 'configure-credentials'): void
  (event: 'open-domains'): void
}>()

const identities = useIdentities()
const domains = useDomains()

const emailAddress = ref('')
const displayName = ref('')
const replyTo = ref('')
const makeDefault = ref(false)
const creating = ref(false)
/** The address of the row whose edit form is open, or `null`. */
const editingId = ref<string | null>(null)
const editName = ref('')
const editReplyTo = ref('')

const rows = computed(() => identities.identities.value)
const warning = computed(() => addressWarning(emailAddress.value, domains.domains.value))
const targetDomain = computed(() => domainOfAddress(emailAddress.value, domains.domains.value))
const empty = computed(() => emptyStateText(domains.domains.value))

onMounted(() => {
  void identities.refresh()
  // Read the domains too, but only if nobody has: `useDomains` is shared, and a
  // refresh here would blank the domain page's own in-flight state.
  if (!domains.loaded.value) void domains.refresh()
})

function resetCreate(): void {
  emailAddress.value = ''
  displayName.value = ''
  replyTo.value = ''
  makeDefault.value = false
}

async function submitCreate(): Promise<void> {
  if (creating.value) return
  const address = emailAddress.value.trim()
  if (address.length === 0) return

  creating.value = true
  const outcome = await identities.create({
    emailAddress: address,
    // Omitted rather than sent as `''`: the schema is strict and the service treats
    // an empty display name as "none", so sending the empty string would be the
    // same result by a longer route — but sending `undefined` keeps "did the user
    // set one" answerable at the call site.
    ...(displayName.value.trim().length > 0 ? { displayName: displayName.value.trim() } : {}),
    ...(replyTo.value.trim().length > 0 ? { replyTo: replyTo.value.trim() } : {}),
    isDefault: makeDefault.value,
  })
  creating.value = false
  if (outcome.ok) resetCreate()
}

function startEdit(identity: SenderIdentity): void {
  editingId.value = identity.id
  editName.value = identity.displayName ?? ''
  editReplyTo.value = identity.replyTo ?? ''
}

function cancelEdit(): void {
  editingId.value = null
  editName.value = ''
  editReplyTo.value = ''
}

const editing = computed<SenderIdentity | null>(
  () => (editingId.value === null ? null : identities.byId(editingId.value)),
)

/** Whether the open edit form has something to save (C-01 refuses a no-op). */
const canSaveEdit = computed(() => {
  const row = editing.value
  if (row === null) return false
  return editDirty(row, { displayName: editName.value, replyTo: editReplyTo.value })
})

async function submitEdit(): Promise<void> {
  const row = editing.value
  if (row === null || !canSaveEdit.value) return

  // Empty means "clear", which is `null` rather than `''`: the service and the
  // column both distinguish "no reply-to" from "a reply-to of nothing".
  const outcome = await identities.update({
    id: row.id,
    displayName: editName.value.trim().length === 0 ? null : editName.value.trim(),
    replyTo: editReplyTo.value.trim().length === 0 ? null : editReplyTo.value.trim(),
  })
  if (outcome.ok) cancelEdit()
}

/** Switches the open edit form to a fresh create, keeping the address prefilled. */
function startCreateFrom(identity: SenderIdentity): void {
  cancelEdit()
  emailAddress.value = identity.emailAddress
}

async function promote(id: string): Promise<void> {
  await identities.setDefault(id)
}
</script>

<template>
  <section class="identities" aria-labelledby="identities-title">
    <header class="head">
      <div>
        <h2 id="identities-title">发件身份</h2>
        <p class="hint">
          这里登记的是本应用可以拿来发信的地址。地址本身不能改——要换地址请新建一个；
          显式名称与回复地址可以随时修改。
        </p>
      </div>
      <button type="button" class="link" :disabled="identities.loading.value" @click="identities.refresh()">
        {{ identities.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <!-- Read failure: keep the last good list, say what happened. -->
    <p v-if="identities.error.value !== null" class="error" role="alert" data-testid="identity-error">
      {{ describeCode(identities.error.value.code) }}
      <button
        v-if="identities.error.value.code === 'AUTH_INVALID'"
        type="button"
        class="inline-link"
        @click="emit('configure-credentials')"
      >
        去填 Key
      </button>
    </p>

    <!-- Create -->
    <form class="create" novalidate @submit.prevent="submitCreate">
      <div class="grid">
        <div class="field-cell">
          <label class="field" for="identity-address">发件地址</label>
          <input
            id="identity-address"
            v-model="emailAddress"
            class="input"
            type="email"
            autocomplete="off"
            spellcheck="false"
            placeholder="hello@example.com"
            :disabled="creating"
            :aria-invalid="identities.createError.value !== null"
            data-testid="identity-address"
          />
        </div>
        <div class="field-cell">
          <label class="field" for="identity-name">显示名（可选）</label>
          <input
            id="identity-name"
            v-model="displayName"
            class="input"
            type="text"
            autocomplete="off"
            placeholder="例如 Hello Team"
            :disabled="creating"
            data-testid="identity-name"
          />
        </div>
        <div class="field-cell">
          <label class="field" for="identity-reply-to">回复地址（可选）</label>
          <input
            id="identity-reply-to"
            v-model="replyTo"
            class="input"
            type="email"
            autocomplete="off"
            spellcheck="false"
            placeholder="留空就用发件地址"
            :disabled="creating"
            data-testid="identity-reply-to"
          />
        </div>
      </div>

      <div class="create-actions">
        <label class="check">
          <input v-model="makeDefault" type="checkbox" :disabled="creating" data-testid="make-default" />
          设为默认发件身份
        </label>
        <button
          type="submit"
          class="primary"
          :disabled="creating || emailAddress.trim().length === 0"
          data-testid="identity-create"
        >
          {{ creating ? '保存中…' : '添加' }}
        </button>
      </div>

      <!-- Preview the consequence while typing: C-01 saves it either way. -->
      <p v-if="warning !== null" class="notice" data-testid="address-warning">{{ warning }}</p>
      <p
        v-else-if="targetDomain !== null && emailAddress.trim().length > 0"
        class="ok-note"
        data-testid="address-ok"
      >
        {{ targetDomain.name }} 可以发信，添加后立即可选为发件人。
      </p>

      <p v-if="identities.createError.value !== null" class="error" role="alert" data-testid="create-error">
        {{ identities.createError.value }}
      </p>
    </form>

    <!-- Empty state -->
    <div v-if="identities.loaded.value && rows.length === 0" class="empty" data-testid="identities-empty">
      <p class="empty-title">{{ empty.title }}</p>
      <p class="empty-note">{{ empty.note }}</p>
      <button type="button" class="secondary" data-testid="empty-open-domains" @click="emit('open-domains')">
        去域名页
      </button>
    </div>

    <!-- List — every row, including the unusable ones (C-02). -->
    <ul v-else class="list">
      <li
        v-for="identity in rows"
        :key="identity.id"
        class="row"
        :data-address="identity.emailAddress"
        :data-usable="String(identity.usableForFrom)"
      >
        <div class="row-head">
          <div class="row-title">
            <span class="name">{{ identity.emailAddress }}</span>
            <span class="badge" :data-tone="identityBadge(identity).tone">
              {{ identityBadge(identity).text }}
            </span>
            <span v-if="identity.displayName !== null" class="display-name">
              {{ senderLabel(identity) }}
            </span>
          </div>

          <div class="row-actions">
            <!-- The From control's real rule: disabled, with the reason on the row. -->
            <select
              class="from-select"
              :disabled="!isSelectableAsFrom(identity)"
              :title="unusableHint(identity) ?? '可作为发件人'"
              :data-testid="`from-select-${identity.emailAddress}`"
            >
              <option :value="identity.emailAddress">
                {{ isSelectableAsFrom(identity) ? '可用作 From' : '不可用作 From' }}
              </option>
            </select>

            <button
              v-if="!identity.isDefault"
              type="button"
              class="action"
              :disabled="identities.promotingId.value === identity.id"
              data-testid="set-default"
              @click="promote(identity.id)"
            >
              {{ identities.promotingId.value === identity.id ? '设置中…' : '设为默认' }}
            </button>
            <span v-else class="default-mark" data-testid="is-default">默认</span>

            <button type="button" class="action" data-testid="edit-button" @click="startEdit(identity)">
              编辑
            </button>
          </div>
        </div>

        <p class="meta">
          <span>域名 <code>{{ identity.domainName }}</code></span>
          <span>回复地址 {{ replyToLabel(identity) }}</span>
        </p>

        <!-- Why the From control refuses this row — never a silent dead end. -->
        <p
          v-if="unusableHint(identity) !== null"
          class="notice"
          data-testid="unusable-notice"
        >
          {{ unusableHint(identity) }}
        </p>

        <!-- Inline edit: display name and reply-to only; the address is text. -->
        <form
          v-if="editingId === identity.id"
          class="edit"
          novalidate
          data-testid="edit-form"
          @submit.prevent="submitEdit"
        >
          <p class="edit-address" data-testid="edit-address">
            <span class="mono">{{ identity.emailAddress }}</span>
            <span class="edit-address-note">地址不可改</span>
            <button type="button" class="inline-link" data-testid="edit-new-instead" @click="startCreateFrom(identity)">
              要点别的新建一个
            </button>
          </p>

          <div class="grid">
            <div class="field-cell">
              <label class="field" :for="`edit-name-${identity.id}`">显示名</label>
              <input
                :id="`edit-name-${identity.id}`"
                v-model="editName"
                class="input"
                type="text"
                autocomplete="off"
                :disabled="identities.updatingId.value === identity.id"
                data-testid="edit-name"
              />
            </div>
            <div class="field-cell">
              <label class="field" :for="`edit-reply-${identity.id}`">回复地址</label>
              <input
                :id="`edit-reply-${identity.id}`"
                v-model="editReplyTo"
                class="input"
                type="email"
                autocomplete="off"
                spellcheck="false"
                placeholder="留空就不设回复地址"
                :disabled="identities.updatingId.value === identity.id"
                data-testid="edit-reply-to"
              />
            </div>
          </div>

          <div class="edit-actions">
            <button type="button" class="secondary" data-testid="edit-cancel" @click="cancelEdit">
              取消
            </button>
            <button
              type="submit"
              class="primary"
              :disabled="!canSaveEdit || identities.updatingId.value === identity.id"
              data-testid="edit-save"
            >
              {{ identities.updatingId.value === identity.id ? '保存中…' : '保存' }}
            </button>
          </div>

          <p
            v-if="identities.updateErrorFor(identity.id) !== null"
            class="error"
            role="alert"
            data-testid="edit-error"
          >
            {{ identities.updateErrorFor(identity.id) }}
          </p>
        </form>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.identities {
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

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}

.field-cell {
  display: flex;
  flex-direction: column;
}

.field {
  display: block;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #3a465c;
}

.input {
  padding: 8px 11px;
  border: 1px solid #c6d0e0;
  border-radius: 8px;
  font-size: 13px;
  background: #ffffff;
  min-width: 0;
}

.input[aria-invalid='true'] {
  border-color: #d1483f;
}

.create-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
}

.check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #46536a;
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
  padding: 8px 18px;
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
  font-size: 12px;
  line-height: 1.7;
}

.ok-note {
  margin: 10px 0 0;
  color: #2f6b45;
  font-size: 12px;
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
  margin: 8px 0 14px;
  font-size: 12px;
  line-height: 1.7;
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

/* Greyed, not hidden: C-02 keeps the row visible and marks it unusable. */
.row[data-usable='false'] {
  background: #fafbfd;
  border-color: #e6eaf2;
}

.row[data-usable='false'] .name {
  color: #6b788f;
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
  flex-wrap: wrap;
}

.name {
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  font-size: 14px;
  font-weight: 600;
  color: #1d2330;
}

.display-name {
  font-size: 12px;
  color: #7d889c;
}

.badge {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid #d8dfeb;
  background: #ffffff;
  font-size: 11px;
  color: #5a6b8c;
}

.badge[data-tone='ok'] {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}

.badge[data-tone='waiting'] {
  border-color: #f1d9a8;
  background: #fff8e8;
  color: #7a5a15;
}

.badge[data-tone='muted'] {
  color: #7d889c;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.from-select {
  padding: 5px 8px;
  border: 1px solid #c6d0e0;
  border-radius: 8px;
  background: #ffffff;
  font-size: 12px;
  color: #3a465c;
}

.from-select:disabled {
  border-style: dashed;
  background: #f6f8fc;
  color: #8d97a8;
}

.action {
  padding: 6px 12px;
  border: 1px solid #c6d0e0;
  background: #ffffff;
  color: #3a465c;
}

.default-mark {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
  font-size: 11px;
}

.meta {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  margin: 10px 0 0;
  font-size: 12px;
  color: #7d889c;
}

.edit {
  margin-top: 14px;
  padding: 14px 16px;
  border: 1px solid #e3e8f1;
  border-radius: 10px;
  background: #fbfcfe;
}

.edit-address {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin: 0 0 12px;
  font-size: 12px;
  color: #46536a;
}

.mono {
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  font-weight: 600;
}

.edit-address-note {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid #d8dfeb;
  background: #ffffff;
  color: #7d889c;
  font-size: 11px;
}

.edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 12px;
}
</style>
