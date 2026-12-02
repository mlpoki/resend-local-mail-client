<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './components/AppIcon.vue'
import AppSidebar from './components/AppSidebar.vue'
import ContextMenu from './components/ContextMenu.vue'
import CredentialBanner from './components/CredentialBanner.vue'
import CredentialModal from './components/CredentialModal.vue'
import InboxPane from './components/InboxPane.vue'
import Domains from './pages/Domains.vue'
import Identities from './pages/Identities.vue'
import MailDetail from './pages/MailDetail.vue'
import Onboarding from './pages/Onboarding.vue'
import Outbound from './pages/Outbound.vue'
import Compose from './pages/Compose.vue'
import Settings from './pages/Settings.vue'
import { RENDERER_EVENT_NAMES } from '../shared/settings'
import type { MailFolder } from '../shared/schemas/mail'
import type { AppNavigatePayload, AppPlaySoundPayload } from '../shared/schemas/settings'
import type { OutboundEmail } from '../shared/schemas/outbound-types'
import { useAppearance } from './stores/appearance'
import { closeContextMenu } from './stores/context-menu'
import { useCredentials } from './stores/credentials'
import { useDomains } from './stores/domains'
import { useMail } from './stores/mail'
import { useOutbound } from './stores/outbound'
import { useSettings } from './stores/settings'
import { useSync } from './stores/sync'

const credentials = useCredentials()
const domains = useDomains()
const mail = useMail()
const outbound = useOutbound()
const settings = useSettings()
const sync = useSync()
const { resolvedTheme, toggleTheme } = useAppearance()

/** Set when the user declines setup: they are in the shell, without a key. */
const skippedSetup = ref(false)
const credentialModalOpen = ref(false)
const view = ref<'inbox' | 'outbound' | 'domains' | 'identities' | 'settings'>('inbox')

type ComposeSession =
  | { key: number; mode: 'new' }
  | { key: number; mode: 'reply'; emailId: string }
  | { key: number; mode: 'draft'; draft: OutboundEmail }

let composeSeq = 0
const composeSession = ref<ComposeSession | null>(null)
const openMailId = ref<string | null>(null)
const windowFocused = ref(true)

const searchDraft = ref(mail.query.value)
const SEARCH_DEBOUNCE_MS = 250
let searchDebounce: ReturnType<typeof setTimeout> | null = null

function applySearchQuery(): void {
  if (searchDebounce !== null) clearTimeout(searchDebounce)
  searchDebounce = setTimeout(() => {
    searchDebounce = null
    if (mail.query.value === searchDraft.value.trim()) return
    mail.setQuery(searchDraft.value)
    void mail.refresh()
  }, SEARCH_DEBOUNCE_MS)
}

watch(
  () => mail.query.value,
  (applied) => {
    if (applied !== searchDraft.value.trim()) searchDraft.value = applied
  },
)

const showingMailList = computed(
  () => view.value === 'inbox' && openMailId.value === null && composeSession.value === null,
)

const topbarTitle = computed(() => {
  if (composeSession.value !== null) {
    if (composeSession.value.mode === 'reply') return '回复邮件'
    if (composeSession.value.mode === 'draft') return '编辑草稿'
    return '撰写新邮件'
  }
  if (view.value === 'inbox' && openMailId.value !== null) return '邮件详情'
  switch (view.value) {
    case 'outbound':
      return '已发送'
    case 'domains':
      return '域名'
    case 'identities':
      return '发件身份'
    case 'settings':
      return '设置'
    default:
      return '收件箱'
  }
})

function onFocus(): void {
  windowFocused.value = true
}

function onBlur(): void {
  windowFocused.value = false
}

function onAppNavigate(event: Event): void {
  const detail = (event as CustomEvent<AppNavigatePayload | undefined>).detail
  if (!detail || detail.view !== 'inbox') return
  composeSession.value = null
  view.value = 'inbox'
  openMailId.value =
    typeof detail.mailId === 'string' && detail.mailId.length > 0 ? detail.mailId : null
  mail.setFolder('inbox')
  mail.setAddress(null)
  mail.setQuery('')
  void mail.refresh()
}

function onAppPlaySound(event: Event): void {
  const detail = (event as CustomEvent<AppPlaySoundPayload | undefined>).detail
  if (!detail) return
  if (typeof detail.fallbackReason === 'string' && detail.fallbackReason.length > 0) {
    settings.handleSoundFallback(detail.fallbackReason)
    return
  }
  if (detail.mode === 'custom') {
    void settings.playCustomNotificationSound()
  }
}

onMounted(() => {
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)
  window.addEventListener(RENDERER_EVENT_NAMES.navigate, onAppNavigate)
  window.addEventListener(RENDERER_EVENT_NAMES.playSound, onAppPlaySound)
  windowFocused.value = document.hasFocus()
})

onBeforeUnmount(() => {
  if (searchDebounce !== null) clearTimeout(searchDebounce)
  window.removeEventListener('focus', onFocus)
  window.removeEventListener('blur', onBlur)
  window.removeEventListener(RENDERER_EVENT_NAMES.navigate, onAppNavigate)
  window.removeEventListener(RENDERER_EVENT_NAMES.playSound, onAppPlaySound)
})

const showOnboarding = computed(
  () => !credentials.loading.value && !credentials.configured.value && !skippedSetup.value,
)

watch(
  () => credentials.configured.value,
  (configured) => {
    if (configured) void domains.refresh()
  },
  { immediate: true },
)

function onConfigured(): void {
  skippedSetup.value = false
}

function onSkip(): void {
  skippedSetup.value = true
}

function openCredentialSetup(): void {
  if (credentials.configured.value) {
    credentialModalOpen.value = true
    return
  }
  skippedSetup.value = false
}

function onCredentialSaved(): void {
  credentialModalOpen.value = false
}

function onCredentialCleared(): void {
  credentialModalOpen.value = false
  skippedSetup.value = false
}

function openInbox(): void {
  composeSession.value = null
  openMailId.value = null
  view.value = 'inbox'
}

function selectMailFolder(folder: MailFolder): void {
  const switchedFolder = mail.folder.value !== folder
  composeSession.value = null
  openMailId.value = null
  view.value = 'inbox'
  if (switchedFolder) {
    mail.setFolder(folder)
    void mail.refresh()
  }
}

function openDomains(): void {
  composeSession.value = null
  view.value = 'domains'
}

function openIdentities(): void {
  composeSession.value = null
  view.value = 'identities'
}

function openOutbound(): void {
  composeSession.value = null
  view.value = 'outbound'
}

function openSettings(): void {
  composeSession.value = null
  view.value = 'settings'
}

function openNewCompose(): void {
  composeSeq += 1
  composeSession.value = { key: composeSeq, mode: 'new' }
}

function openReplyCompose(payload: { id: string }): void {
  composeSeq += 1
  composeSession.value = { key: composeSeq, mode: 'reply', emailId: payload.id }
}

function openDraftCompose(payload: { id: string }): void {
  const draft = outbound.rows.value.find((row) => row.id === payload.id) ?? null
  if (draft === null) return
  composeSeq += 1
  composeSession.value = { key: composeSeq, mode: 'draft', draft }
}

function closeCompose(): void {
  composeSession.value = null
}

function onComposeSent(): void {
  composeSession.value = null
  view.value = 'outbound'
}

function onOpenMail(payload: { id: string }): void {
  openMailId.value = payload.id
}

function closeMail(): void {
  openMailId.value = null
}

// Let the new page mount in the same update while the entrance animation plays.
function leaveView(_element: Element, done: () => void): void {
  done()
}

function onShellContextMenu(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (
    target !== null &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    closeContextMenu()
    return
  }
  event.preventDefault()
  closeContextMenu()
}
</script>

<template>
  <div v-if="credentials.loading.value" class="booting" aria-live="polite">正在启动…</div>

  <Onboarding v-else-if="showOnboarding" @configured="onConfigured" @skip="onSkip" />

  <main v-else class="shell" @contextmenu="onShellContextMenu">
    <AppSidebar
      :view="view"
      :compose-active="composeSession !== null"
      :window-focused="windowFocused"
      @compose="openNewCompose"
      @select-inbox="openInbox"
      @select-folder="selectMailFolder"
      @select-outbound="openOutbound"
      @select-domains="openDomains"
      @select-identities="openIdentities"
      @select-settings="openSettings"
      @open-credentials="openCredentialSetup"
    />

    <div class="shell-main">
      <header class="topbar">
        <div class="topbar-left">
          <div v-if="showingMailList" class="topbar-search">
            <AppIcon name="search" />
            <input
              v-model="searchDraft"
              type="search"
              class="topbar-search-input m3-input"
              placeholder="搜索主题与正文"
              aria-label="搜索主题与正文"
              data-testid="mail-search"
              @input="applySearchQuery"
            />
          </div>
          <div v-else class="topbar-title-bar">
            <button
              v-if="composeSession !== null"
              type="button"
              class="topbar-back m3-button m3-button--text"
              @click="closeCompose"
            >
              <AppIcon name="back" />
              返回
            </button>
            <button
              v-else-if="view === 'inbox' && openMailId !== null"
              type="button"
              class="topbar-back m3-button m3-button--text"
              @click="closeMail"
            >
              <AppIcon name="back" />
              返回列表
            </button>
            <span class="topbar-title">{{ topbarTitle }}</span>
          </div>
        </div>

        <div class="topbar-actions">
          <button
            type="button"
            class="status"
            :data-configured="credentials.configured.value"
            :title="credentials.configured.value ? '点击管理或更换 API Key' : '点击配置 API Key'"
            @click="openCredentialSetup"
          >
            <span class="status-dot" aria-hidden="true"></span>
            {{ credentials.configured.value ? '凭据已配置' : '凭据未配置' }}
          </button>
          <button
            type="button"
            class="theme-toggle m3-button m3-button--text"
            data-testid="theme-toggle"
            :aria-label="resolvedTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
            :title="resolvedTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
            @click="toggleTheme"
          >
            <AppIcon :name="resolvedTheme === 'dark' ? 'sun' : 'moon'" />
          </button>
        </div>
      </header>

      <div class="shell-scroll">
        <div class="shell-content">
          <CredentialBanner />

          <div
            v-if="settings.soundFallbackNotice.value !== null && view !== 'settings'"
            class="sound-fallback-banner m3-fade-in"
            role="status"
            data-testid="global-sound-fallback-notice"
          >
            <span>{{ settings.soundFallbackNotice.value }}</span>
            <div class="sound-fallback-actions">
              <button type="button" class="m3-button m3-button--text" @click="openSettings">前往设置</button>
              <button
                type="button"
                class="m3-button m3-button--text"
                @click="settings.dismissSoundFallbackNotice()"
              >
                关闭
              </button>
            </div>
          </div>

          <SyncStatus
            mode="alert"
            :visible="windowFocused"
            @open-domains="openDomains"
            @open-credentials="openCredentialSetup"
          />

          <Transition name="m3-page" mode="out-in" @leave="leaveView">
            <Compose
              v-if="composeSession !== null"
              :key="`compose-${composeSession.key}`"
              class="m3-workspace"
              :reply-email-id="composeSession.mode === 'reply' ? composeSession.emailId : null"
              :initial-draft="composeSession.mode === 'draft' ? composeSession.draft : null"
              @close="closeCompose"
              @sent="onComposeSent"
              @open-domains="openDomains"
            />

            <MailDetail
              v-else-if="view === 'inbox' && openMailId !== null"
              :key="`detail-${openMailId}`"
              class="m3-workspace"
              :mail-id="openMailId"
              @close="closeMail"
              @reply="openReplyCompose"
            />

            <InboxPane
              v-else-if="view === 'inbox'"
              key="view-inbox"
              class="m3-workspace"
              :configured="credentials.configured.value"
              :receiving="domains.hasReceivingChannel.value"
              :sync-state="sync.report.value?.state ?? null"
              :mail-count="sync.report.value?.mailCount ?? null"
              @configure="openCredentialSetup"
              @open-domains="openDomains"
              @open="onOpenMail"
              @reply="openReplyCompose"
            />

            <Outbound
              v-else-if="view === 'outbound'"
              key="view-outbound"
              class="m3-workspace"
              @open-draft="openDraftCompose"
            />

            <Identities
              v-else-if="view === 'identities'"
              key="view-identities"
              class="m3-workspace"
              @configure-credentials="openCredentialSetup"
              @open-domains="openDomains"
            />

            <Settings
              v-else-if="view === 'settings'"
              key="view-settings"
              class="m3-workspace"
              @configure-credentials="openCredentialSetup"
            />

            <Domains
              v-else
              key="view-domains"
              class="m3-workspace"
              @configure-credentials="openCredentialSetup"
            />
          </Transition>
        </div>
      </div>
    </div>

    <CredentialModal
      :open="credentialModalOpen"
      @close="credentialModalOpen = false"
      @saved="onCredentialSaved"
      @cleared="onCredentialCleared"
    />

    <ContextMenu />
  </main>
</template>

<style scoped>
.booting {
  display: grid;
  place-items: center;
  min-height: 100vh;
  color: var(--md-text-secondary);
}

.shell {
  display: flex;
  height: 100vh;
  overflow: hidden;
}

.shell-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex: none;
  min-height: 58px;
  padding: 10px clamp(16px, 2.5vw, 28px) 8px;
  background: var(--md-toolbar-bg);
}

.topbar-left {
  flex: 1;
  min-width: 0;
  max-width: 520px;
}

.topbar-search {
  position: relative;
}

.topbar-search .app-icon {
  position: absolute;
  inset-inline-start: 14px;
  top: 50%;
  width: 17px;
  height: 17px;
  transform: translateY(-50%);
  color: var(--md-text-muted);
  pointer-events: none;
}

.topbar-search-input {
  width: 100%;
  min-height: 40px;
  padding: 7px 14px 7px 40px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-search);
  backdrop-filter: var(--md-glass-filter, none);
}

.topbar-title-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.topbar-back {
  min-height: 32px;
  padding: 4px 10px;
}

.topbar-title {
  color: var(--md-text-secondary);
  font-size: 14px;
  font-weight: 650;
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  white-space: nowrap;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 11px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-neutral-bg);
  color: var(--md-neutral-text);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.status[data-configured='true'] {
  background: color-mix(in srgb, var(--md-success-bg) 82%, transparent);
  color: var(--md-success-text);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.theme-toggle {
  width: 36px;
  min-height: 36px;
  padding: 0;
  color: var(--md-text-secondary);
}

.shell-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px clamp(16px, 2.5vw, 28px) 20px;
}

.shell-content {
  max-width: var(--md-canvas-layout);
  margin: 0 auto;
}

.sound-fallback-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 8px 14px;
  border-radius: var(--md-radius-panel);
  background: var(--md-warning-bg);
  color: var(--md-warning-text);
}

.sound-fallback-actions {
  display: flex;
  gap: 4px;
  flex: none;
}

.sound-fallback-actions button {
  color: inherit;
}
</style>
