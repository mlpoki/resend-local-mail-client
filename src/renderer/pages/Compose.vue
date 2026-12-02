<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { OutboundDraftResult, OutboundEmail, OutboundSendResult } from '../../shared/schemas/outbound-types'
import type { ReplyFallbackTier, ReplyPrepareResult } from '../../shared/schemas/reply-types'
import AppIcon from '../components/AppIcon.vue'
import FromFallbackNotice from '../components/FromFallbackNotice.vue'
import MailBodyFrame from '../components/MailBodyFrame.vue'
import RichTextEditor from '../components/RichTextEditor.vue'
import { callIpc, describeFailure } from '../lib/api'
import { bridge } from '../lib/bridge'
import { plainTextToHtml, serializeComposeBody } from '../lib/compose-body'
import { useDomains } from '../stores/domains'
import { useIdentities } from '../stores/identities'
import { useOutbound } from '../stores/outbound'
import { evaluateFromCapability, parseRecipientInput } from './compose-view'

const props = withDefaults(
  defineProps<{
    replyEmailId?: string | null
    initialDraft?: OutboundEmail | null
  }>(),
  {
    replyEmailId: null,
    initialDraft: null,
  },
)

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'sent', result: OutboundSendResult): void
  (event: 'open-domains'): void
}>()

const identities = useIdentities()
const domains = useDomains()
const outbound = useOutbound()

const loading = ref(false)
const loadError = ref<string | null>(null)
const draftId = ref<string | null>(null)
const fromAddress = ref('')
const toInput = ref('')
const ccInput = ref('')
const bccInput = ref('')
const showCcBcc = ref(false)
const subject = ref('')
const rawHtml = ref('')
const inReplyTo = ref<string | null>(null)
const references = ref<string[]>([])

const fallbackTier = ref<ReplyFallbackTier | null>(null)
const fallbackReason = ref<string | null>(null)
const matchedRecipient = ref<string | null>(null)
const preparedFrom = ref<{ address: string; sendable: boolean } | null>(null)
const threadUncertain = ref(false)
const threadUncertainReason = ref<string | null>(null)

const previewOpen = ref(false)
const saving = ref(false)
const sending = ref(false)
const statusMessage = ref<string | null>(null)
const submitError = ref<string | null>(null)
const touchedTo = ref(false)
const touchedCc = ref(false)
const touchedBcc = ref(false)
const submitAttempted = ref(false)

const toParsed = computed(() => parseRecipientInput(toInput.value))
const ccParsed = computed(() => parseRecipientInput(ccInput.value))
const bccParsed = computed(() => parseRecipientInput(bccInput.value))

const toError = computed(() => {
  if (toParsed.value.invalid.length > 0) {
    return `收件人地址格式不对：${toParsed.value.invalid.join(', ')}`
  }
  if ((touchedTo.value || submitAttempted.value) && toParsed.value.valid.length === 0) {
    return '请至少填写一个有效收件人地址。'
  }
  return null
})

const ccError = computed(() => {
  if ((touchedCc.value || submitAttempted.value || ccInput.value.trim().length > 0) && ccParsed.value.invalid.length > 0) {
    return `抄送地址格式不对：${ccParsed.value.invalid.join(', ')}`
  }
  return null
})

const bccError = computed(() => {
  if ((touchedBcc.value || submitAttempted.value || bccInput.value.trim().length > 0) && bccParsed.value.invalid.length > 0) {
    return `密送地址格式不对：${bccParsed.value.invalid.join(', ')}`
  }
  return null
})

const fromOptions = computed(() => {
  const list = identities.identities.value.map((identity) => ({
    address: identity.emailAddress,
    label: identity.displayName
      ? `${identity.displayName} <${identity.emailAddress}>`
      : identity.emailAddress,
  }))
  const current = fromAddress.value.trim().toLowerCase()
  if (current.length > 0 && !list.some((item) => item.address === current)) {
    return [{ address: current, label: `${current}（原收件/草稿地址）` }, ...list]
  }
  return list
})

const fromCapability = computed(() => {
  const evaluated = evaluateFromCapability(
    fromAddress.value,
    identities.identities.value,
    domains.domains.value,
  )
  if (evaluated.canSend) return evaluated
  // When remote domain.list failed (offline / no API key), trust reply.prepare's
  // local domains check for its recommended From address until domains load.
  const current = fromAddress.value.trim().toLowerCase()
  if (
    !domains.loaded.value &&
    preparedFrom.value !== null &&
    preparedFrom.value.address === current &&
    preparedFrom.value.sendable
  ) {
    return { canSend: true, reason: null }
  }
  return evaluated
})

const serialized = computed(() => serializeComposeBody(rawHtml.value))

const hasRecipientErrors = computed(
  () =>
    toParsed.value.invalid.length > 0 ||
    ccParsed.value.invalid.length > 0 ||
    bccParsed.value.invalid.length > 0 ||
    toParsed.value.valid.length === 0,
)

const sendDisabled = computed(
  () =>
    loading.value ||
    saving.value ||
    sending.value ||
    !fromCapability.value.canSend ||
    hasRecipientErrors.value,
)

function buildDraftPayload() {
  return {
    ...(draftId.value !== null ? { id: draftId.value } : {}),
    from: fromAddress.value.trim().toLowerCase(),
    to: [...toParsed.value.valid],
    ...(ccParsed.value.valid.length > 0 ? { cc: [...ccParsed.value.valid] } : {}),
    ...(bccParsed.value.valid.length > 0 ? { bcc: [...bccParsed.value.valid] } : {}),
    subject: subject.value,
    ...(serialized.value.text.length > 0 ? { text: serialized.value.text } : {}),
    ...(serialized.value.html.length > 0 ? { html: serialized.value.html } : {}),
    ...(inReplyTo.value !== null ? { inReplyTo: inReplyTo.value } : {}),
    ...(references.value.length > 0 ? { references: [...references.value] } : {}),
  }
}

async function initCompose(): Promise<void> {
  loading.value = true
  loadError.value = null
  try {
    await Promise.all([identities.refresh(), domains.refresh()])

    if (props.replyEmailId !== null) {
      const prepared = await callIpc<ReplyPrepareResult>(() =>
        bridge().reply.prepare({ emailId: props.replyEmailId! }),
      )
      fromAddress.value = prepared.from ?? ''
      preparedFrom.value =
        prepared.from !== null
          ? { address: prepared.from.trim().toLowerCase(), sendable: prepared.fromSendable }
          : null
      toInput.value = prepared.to.join(', ')
      subject.value = prepared.subject
      inReplyTo.value = prepared.inReplyTo
      references.value = prepared.references
      fallbackTier.value = prepared.fallbackTier
      fallbackReason.value = prepared.fallbackReason
      matchedRecipient.value = prepared.matchedRecipient
      threadUncertain.value = prepared.threadUncertain
      threadUncertainReason.value = prepared.threadUncertainReason
      return
    }

    if (props.initialDraft !== null) {
      const draft = props.initialDraft
      draftId.value = draft.id
      fromAddress.value = draft.fromAddress
      toInput.value = draft.to.join(', ')
      ccInput.value = draft.cc.join(', ')
      bccInput.value = draft.bcc.join(', ')
      showCcBcc.value = draft.cc.length > 0 || draft.bcc.length > 0
      subject.value = draft.subject
      rawHtml.value =
        draft.htmlBody && draft.htmlBody.trim().length > 0
          ? draft.htmlBody
          : plainTextToHtml(draft.textBody ?? '')
      inReplyTo.value = draft.inReplyTo
      references.value = [...draft.references]
      return
    }

    fromAddress.value =
      identities.defaultIdentity.value?.emailAddress ??
      identities.identities.value[0]?.emailAddress ??
      ''
  } catch (failure) {
    loadError.value = describeFailure(failure)
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void initCompose()
})

async function saveDraft(): Promise<string | null> {
  submitAttempted.value = true
  statusMessage.value = null
  submitError.value = null

  if (fromAddress.value.trim().length === 0) {
    submitError.value = '请先选择发件地址。'
    return null
  }
  if (hasRecipientErrors.value) {
    return null
  }

  saving.value = true
  try {
    const saved = await callIpc<OutboundDraftResult>(() =>
      bridge().outbound.draft(buildDraftPayload()),
    )
    draftId.value = saved.id
    statusMessage.value = '草稿已保存。'
    return saved.id
  } catch (failure) {
    submitError.value = describeFailure(failure)
    return null
  } finally {
    saving.value = false
  }
}

async function sendMail(): Promise<void> {
  submitAttempted.value = true
  statusMessage.value = null
  submitError.value = null

  if (sendDisabled.value) return

  sending.value = true
  try {
    const saved = await callIpc<OutboundDraftResult>(() =>
      bridge().outbound.draft(buildDraftPayload()),
    )
    draftId.value = saved.id
    const result = await callIpc<OutboundSendResult>(() =>
      bridge().outbound.send({ id: saved.id }),
    )
    if (result.status === 'failed') {
      submitError.value = result.errorMessage || '发送失败，请检查后重试。'
      return
    }
    await outbound.refresh()
    emit('sent', result)
  } catch (failure) {
    submitError.value = describeFailure(failure)
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <section class="compose-page" data-testid="compose-page">
    <header class="m3-page-head">
      <h2>{{ replyEmailId ? '回复邮件' : initialDraft ? '编辑草稿' : '写信' }}</h2>
      <button type="button" class="m3-button m3-button--text" data-testid="compose-close" @click="emit('close')">
        <AppIcon name="back" />
        返回
      </button>
    </header>

    <p v-if="loading" class="state-line" data-testid="compose-loading">正在准备写信数据…</p>
    <p v-else-if="loadError !== null" class="banner-error m3-fade-in" role="alert" data-testid="compose-load-error">
      {{ loadError }}
    </p>

    <template v-else>
      <FromFallbackNotice
        :tier="fallbackTier"
        :from="fromAddress || null"
        :matched-recipient="matchedRecipient"
        :fallback-reason="fallbackReason"
        :thread-uncertain="threadUncertain"
        :thread-uncertain-reason="threadUncertainReason"
      />

      <div class="field">
        <label for="compose-from-select">发件身份 (From)</label>
        <select
          id="compose-from-select"
          v-model="fromAddress"
          class="m3-input m3-mono"
          data-testid="compose-from"
        >
          <option v-if="fromOptions.length === 0" value="">（暂无发件身份）</option>
          <option v-for="option in fromOptions" :key="option.address" :value="option.address">
            {{ option.label }}
          </option>
        </select>
        <p
          v-if="!fromCapability.canSend && fromCapability.reason"
          class="inline-error"
          role="alert"
          data-testid="compose-domain-blocked"
        >
          {{ fromCapability.reason }}
          <button
            type="button"
            class="m3-button m3-button--text"
            data-testid="compose-go-domains"
            @click="emit('open-domains')"
          >
            前往域名页配置
          </button>
        </p>
      </div>

      <div class="field">
        <div class="label-row">
          <label for="compose-to-input">收件人 (To)</label>
          <button
            type="button"
            class="m3-button m3-button--text"
            data-testid="compose-toggle-cc-bcc"
            @click="showCcBcc = !showCcBcc"
          >
            {{ showCcBcc ? '收起抄送/密送' : '添加抄送/密送' }}
          </button>
        </div>
        <input
          id="compose-to-input"
          v-model="toInput"
          type="text"
          class="m3-input m3-mono"
          placeholder="多个地址可用逗号或空格分隔"
          data-testid="compose-to"
          @blur="touchedTo = true"
        />
        <p v-if="toError !== null" class="inline-error" role="alert" data-testid="compose-to-error">
          {{ toError }}
        </p>
      </div>

      <div v-if="showCcBcc" class="cc-bcc-grid">
        <div class="field">
          <label for="compose-cc-input">抄送 (CC)</label>
          <input
            id="compose-cc-input"
            v-model="ccInput"
            type="text"
            class="m3-input m3-mono"
            placeholder="可选，多个地址用逗号分隔"
            data-testid="compose-cc"
            @blur="touchedCc = true"
          />
          <p v-if="ccError !== null" class="inline-error" role="alert" data-testid="compose-cc-error">
            {{ ccError }}
          </p>
        </div>

        <div class="field">
          <label for="compose-bcc-input">密送 (BCC)</label>
          <input
            id="compose-bcc-input"
            v-model="bccInput"
            type="text"
            class="m3-input m3-mono"
            placeholder="可选，多个地址用逗号分隔"
            data-testid="compose-bcc"
            @blur="touchedBcc = true"
          />
          <p v-if="bccError !== null" class="inline-error" role="alert" data-testid="compose-bcc-error">
            {{ bccError }}
          </p>
        </div>
      </div>

      <div class="field">
        <label for="compose-subject-input">主题</label>
        <input
          id="compose-subject-input"
          v-model="subject"
          type="text"
          class="m3-input"
          placeholder="邮件主题"
          data-testid="compose-subject"
        />
      </div>

      <div class="field">
        <div class="label-row">
          <span>正文</span>
          <button
            type="button"
            class="m3-button"
            data-testid="compose-toggle-preview"
            @click="previewOpen = !previewOpen"
          >
            {{ previewOpen ? '关闭预览' : '预览发送内容' }}
          </button>
        </div>
        <RichTextEditor v-model="rawHtml" />
      </div>

      <section
        v-if="previewOpen"
        class="preview-box m3-fade-in"
        data-testid="compose-preview"
        :data-serialized-html="serialized.html"
      >
        <h3>发送内容预览（与提交一致）</h3>
        <div class="preview-split">
          <div>
            <p class="preview-label">HTML 预览</p>
            <MailBodyFrame :html="serialized.html" />
          </div>
          <div>
            <p class="preview-label">纯文本派生 (text_body)</p>
            <pre class="preview-text" data-testid="compose-preview-text">{{
              serialized.text || '（空正文）'
            }}</pre>
          </div>
        </div>
      </section>

      <p v-if="statusMessage !== null" class="banner-ok m3-fade-in" role="status" data-testid="compose-status">
        {{ statusMessage }}
      </p>
      <p v-if="submitError !== null" class="banner-error m3-fade-in" role="alert" data-testid="compose-error">
        {{ submitError }}
      </p>

      <div class="compose-actions">
        <button
          type="button"
          class="m3-button"
          :disabled="saving || sending"
          data-testid="compose-save-draft"
          @click="saveDraft"
        >
          {{ saving ? '保存中…' : '保存草稿' }}
        </button>
        <button
          type="button"
          class="m3-button m3-button--filled"
          :disabled="sendDisabled"
          data-testid="compose-send"
          @click="sendMail"
        >
          <AppIcon name="send" />
          {{ sending ? '发送中…' : '发送' }}
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.field { display: grid; gap: 6px; margin-top: 14px; }
.field label, .label-row > span { color: var(--md-text-secondary); font-weight: 650; }
.label-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.label-row button, .inline-error button { min-height: 30px; padding: 3px 12px; font-size: 12px; }
.cc-bcc-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
select { min-height: 42px; }
.inline-error { margin: 0; color: var(--md-danger-text); font-size: 13px; }
.state-line { color: var(--md-text-muted); }

.preview-box, .banner-ok, .banner-error {
  margin: 16px 0 0;
  padding: 12px 16px;
  border-radius: var(--md-radius-panel);
}
.banner-ok { background: var(--md-success-bg); color: var(--md-success-text); }
.banner-error { background: var(--md-danger-bg); color: var(--md-danger-text); }
.preview-box {
  border: 1px solid var(--md-hairline);
  background: var(--md-surface-container-low);
}
.preview-box h3 { margin: 0 0 10px; font-size: 15px; font-weight: 650; }
.preview-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.preview-label { margin: 0 0 6px; color: var(--md-text-muted); font-size: 12px; }
.preview-text {
  max-height: 240px;
  margin: 0;
  padding: 12px;
  overflow: auto;
  border-radius: var(--md-radius-input);
  background: var(--md-surface-container);
  color: var(--md-text-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.compose-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--md-hairline);
}
.compose-actions button { min-height: 42px; padding-inline: 18px; }
.compose-actions .app-icon { width: 17px; height: 17px; }
</style>
