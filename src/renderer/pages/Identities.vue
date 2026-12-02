<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { describeCode } from '../lib/api'
import { copyText, openContextMenu } from '../stores/context-menu'
import { useDomains } from '../stores/domains'
import { useIdentities } from '../stores/identities'
import {
  addressWarning,
  domainOfAddress,
  editDirty,
  emptyStateText,
  identityBadge,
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
 *  2. An unusable identity stays in the list with an explanation.
 *  3. **The create form previews the consequence.** Typing an address under an
 *     unverified domain is allowed (C-01 saves it) and produces an unusable identity;
 *     saying so while typing is cheaper than discovering it after.
 *
 * The shared domain store supplies the create form's preview. When it changes,
 * re-read the identities so the list reflects the updated local mirror.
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
const confirmDeleteId = ref<string | null>(null)

const rows = computed(() => identities.identities.value)
const warning = computed(() => addressWarning(emailAddress.value, domains.domains.value))
const targetDomain = computed(() => domainOfAddress(emailAddress.value, domains.domains.value))
const empty = computed(() => emptyStateText(domains.domains.value))

onMounted(() => {
  void identities.refresh()
  if (!domains.loaded.value && !domains.loading.value) void domains.refresh()
})

watch(domains.domains, () => {
  void identities.refresh()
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
  confirmDeleteId.value = null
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
  if (outcome.ok && editingId.value === row.id) cancelEdit()
}

/** Switches the open edit form to a fresh create, keeping the address prefilled. */
function startCreateFrom(identity: SenderIdentity): void {
  cancelEdit()
  emailAddress.value = identity.emailAddress
}

async function promote(id: string): Promise<void> {
  await identities.setDefault(id)
}

function requestDelete(identity: SenderIdentity): void {
  if (editingId.value === identity.id) cancelEdit()
  confirmDeleteId.value = identity.id
}

function cancelDelete(): void {
  confirmDeleteId.value = null
}

async function confirmDelete(identity: SenderIdentity): Promise<void> {
  const outcome = await identities.remove(identity.id)
  if (outcome.ok && confirmDeleteId.value === identity.id) {
    confirmDeleteId.value = null
  }
}

function openIdentityMenu(identity: SenderIdentity, event: MouseEvent): void {
  openContextMenu(event, [
    {
      label: '设为默认',
      icon: 'check',
      disabled:
        identity.isDefault ||
        !identity.usableForFrom ||
        identities.promotingId.value === identity.id,
      action: () => promote(identity.id),
    },
    {
      label: '编辑身份',
      icon: 'edit',
      action: () => startEdit(identity),
    },
    {
      label: '复制发件地址',
      icon: 'copy',
      action: () => copyText(identity.emailAddress, '已复制发件地址'),
    },
    { type: 'divider' },
    {
      label: '删除身份',
      icon: 'trash',
      danger: true,
      disabled: identities.deletingId.value === identity.id,
      action: () => requestDelete(identity),
    },
  ])
}
</script>

<template>
  <section class="identities m3-management" aria-labelledby="identities-title">
    <header class="head m3-page-head">
      <div>
        <h2 id="identities-title">发件身份</h2>
        <p class="hint">
          这里登记的是本应用可以拿来发信的地址。地址本身不能改——要换地址请新建一个；
          显示名与回复地址可以随时修改。
        </p>
      </div>
      <button type="button" class="link m3-button" :disabled="identities.loading.value" @click="identities.refresh()">
        {{ identities.loading.value ? '刷新中…' : '刷新' }}
      </button>
    </header>

    <!-- Read failure: keep the last good list, say what happened. -->
    <p v-if="identities.error.value !== null" class="error m3-fade-in" role="alert" data-testid="identity-error">
      {{ describeCode(identities.error.value.code) }}
      <button
        v-if="identities.error.value.code === 'AUTH_INVALID'"
        type="button"
        class="inline-link m3-button m3-button--text"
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
            class="input m3-input"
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
            class="input m3-input"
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
            class="input m3-input"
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
          class="primary m3-button m3-button--filled"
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
        <code>{{ targetDomain.name }}</code> 可以发信，添加后立即可选为发件人。
      </p>

      <p v-if="identities.createError.value !== null" class="error m3-fade-in" role="alert" data-testid="create-error">
        {{ identities.createError.value }}
      </p>
    </form>

    <!-- Empty state -->
    <div v-if="identities.loaded.value && rows.length === 0" class="empty" data-testid="identities-empty">
      <p class="empty-title">{{ empty.title }}</p>
      <p class="empty-note">{{ empty.note }}</p>
      <button type="button" class="secondary m3-button" data-testid="empty-open-domains" @click="emit('open-domains')">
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
        @contextmenu.prevent="openIdentityMenu(identity, $event)"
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
            <button
              v-if="!identity.isDefault"
              type="button"
              class="action m3-button"
              :disabled="identities.promotingId.value === identity.id"
              data-testid="set-default"
              @click="promote(identity.id)"
            >
              {{ identities.promotingId.value === identity.id ? '设置中…' : '设为默认' }}
            </button>
            <span v-else class="default-mark" data-testid="is-default">默认</span>

            <button type="button" class="action m3-button" data-testid="edit-button" @click="startEdit(identity)">
              编辑
            </button>

            <button
              type="button"
              class="action m3-button m3-button--danger"
              :data-testid="`identity-delete-${identity.id}`"
              :disabled="identities.deletingId.value === identity.id"
              @click="requestDelete(identity)"
            >
              {{ identities.deletingId.value === identity.id ? '删除中…' : '删除' }}
            </button>
          </div>
        </div>

        <p class="meta">
          <span>域名 <code>{{ identity.domainName }}</code></span>
          <span>回复地址 <code>{{ replyToLabel(identity) }}</code></span>
        </p>

        <p
          v-if="unusableHint(identity) !== null"
          class="notice"
          data-testid="unusable-notice"
        >
          {{ unusableHint(identity) }}
        </p>

        <div
          v-if="confirmDeleteId === identity.id"
          class="delete-confirm m3-fade-in"
          role="alertdialog"
          :data-testid="`identity-delete-confirm-${identity.id}`"
        >
          <p class="delete-confirm-text">
            {{
              identity.isDefault
                ? `这是当前默认发件身份，删除后需重新设置默认身份。确认删除 ${identity.emailAddress} 吗？`
                : `确认删除发件身份 ${identity.emailAddress} 吗？历史发送记录不受影响。`
            }}
          </p>
          <div class="delete-confirm-actions">
            <button
              type="button"
              class="m3-button m3-button--text"
              :data-testid="`identity-delete-cancel-${identity.id}`"
              :disabled="identities.deletingId.value === identity.id"
              @click="cancelDelete"
            >
              取消
            </button>
            <button
              type="button"
              class="m3-button m3-button--danger"
              :data-testid="`identity-delete-submit-${identity.id}`"
              :disabled="identities.deletingId.value === identity.id"
              @click="confirmDelete(identity)"
            >
              {{ identities.deletingId.value === identity.id ? '删除中…' : '确认删除' }}
            </button>
          </div>
        </div>

        <!-- Inline edit: display name and reply-to only; the address is text. -->
        <form
          v-if="editingId === identity.id"
          class="edit m3-fade-in"
          novalidate
          data-testid="edit-form"
          @submit.prevent="submitEdit"
        >
          <p class="edit-address" data-testid="edit-address">
            <span class="mono">{{ identity.emailAddress }}</span>
            <span class="edit-address-note">地址不可改</span>
            <button type="button" class="inline-link m3-button m3-button--text" data-testid="edit-new-instead" @click="startCreateFrom(identity)">
              新建其他地址
            </button>
          </p>

          <div class="grid">
            <div class="field-cell">
              <label class="field" :for="`edit-name-${identity.id}`">显示名</label>
              <input
                :id="`edit-name-${identity.id}`"
                v-model="editName"
                class="input m3-input"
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
                class="input m3-input"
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
            <button type="button" class="secondary m3-button" data-testid="edit-cancel" @click="cancelEdit">
              取消
            </button>
            <button
              type="submit"
              class="primary m3-button m3-button--filled"
              :disabled="!canSaveEdit || identities.updatingId.value === identity.id"
              data-testid="edit-save"
            >
              {{ identities.updatingId.value === identity.id ? '保存中…' : '保存' }}
            </button>
          </div>

          <p
            v-if="identities.updateErrorFor(identity.id) !== null"
            class="error m3-fade-in"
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
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.field-cell { min-width: 0; }
.field-cell .input { width: 100%; }
.field-cell input[type='email'], .mono { font-family: var(--font-mono); }
.create-actions, .edit-actions { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.create-actions { justify-content: space-between; }
.check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.check input { accent-color: var(--md-primary); }

.row[data-usable='false'] .name, .row[data-usable='false'] .display-name { color: var(--md-text-muted); }
.row[data-usable='false'] .badge { background: var(--md-neutral-bg); color: var(--md-neutral-text); }
.display-name { color: var(--md-text-secondary); overflow-wrap: anywhere; }
.default-mark { background: var(--md-info-bg); color: var(--md-info-text); }

.notice, .ok-note {
  margin: 8px 0 0;
  padding: 8px 12px;
  border-radius: var(--md-radius-input);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
  font-size: 13px;
}
.row[data-usable='false'] .notice { background: var(--md-neutral-bg); color: var(--md-neutral-text); }
.ok-note { background: var(--md-success-bg); color: var(--md-success-text); }

.edit {
  margin-top: 12px;
  padding: 14px 16px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container);
}
.edit .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.edit-address { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 0 0 8px; overflow-wrap: anywhere; }
.edit-address-note { color: var(--md-text-muted); font-size: 12px; }
.edit-actions { justify-content: flex-end; }
.delete-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding: 10px 14px;
  border-radius: var(--md-radius-panel);
  background: var(--md-danger-bg);
  color: var(--md-danger-text);
}
.delete-confirm-text { margin: 0; font-size: 13px; }
.delete-confirm-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.delete-confirm-actions .m3-button--text { color: inherit; }
</style>
