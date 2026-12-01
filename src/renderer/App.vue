<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CredentialBanner from './components/CredentialBanner.vue'
import InboxPane from './components/InboxPane.vue'
import SyncStatus from './components/SyncStatus.vue'
import Domains from './pages/Domains.vue'
import Identities from './pages/Identities.vue'
import MailDetail from './pages/MailDetail.vue'
import Onboarding from './pages/Onboarding.vue'
import Outbound from './pages/Outbound.vue'
import Compose from './pages/Compose.vue'
import Settings from './pages/Settings.vue'
import { RENDERER_EVENT_NAMES } from '../shared/settings'
import type { AppNavigatePayload, AppPlaySoundPayload } from '../shared/schemas/settings'
import type { OutboundEmail } from '../shared/schemas/outbound-types'
import { useCredentials } from './stores/credentials'
import { useDomains } from './stores/domains'
import { useMail } from './stores/mail'
import { useOutbound } from './stores/outbound'
import { useSettings } from './stores/settings'
import { useSync } from './stores/sync'

/**
 * Application root.
 *
 * A11 owns both credential branches: no usable credential → onboarding; any later
 * launch → straight into the shell. The second branch is how "still configured
 * after a restart" is observed from the UI.
 *
 * The credential form is never a hard gate. The spec requires "未配置时主界面不
 * 阻塞", so the user can decline setup and work in the shell; the inbox then shows
 * a guide bar instead of pretending there is no mail.
 *
 * Two panes, one window: the inbox is the default view and the domain page is the
 * one the "no receiving channel" bar leads to. A full router would be a dependency
 * for two screens that never need history.
 */
const credentials = useCredentials()
const domains = useDomains()
const mail = useMail()
const outbound = useOutbound()
const settings = useSettings()
const sync = useSync()

/** Set when the user declines setup: they are in the shell, without a key. */
const skippedSetup = ref(false)
const view = ref<'inbox' | 'outbound' | 'domains' | 'identities' | 'settings'>('inbox')

type ComposeSession =
  | { key: number; mode: 'new' }
  | { key: number; mode: 'reply'; emailId: string }
  | { key: number; mode: 'draft'; draft: OutboundEmail }

let composeSeq = 0
const composeSession = ref<ComposeSession | null>(null)

/**
 * The mail whose detail is open, or `null`.
 *
 * Kept apart from `view` because the two are different axes: `view` selects a top-level page and
 * stays `inbox` while a mail is open, so closing the detail returns to the folder the reader was
 * looking at rather than resetting their filter.
 */
const openMailId = ref<string | null>(null)

/**
 * Whether the window is focused.
 *
 * Owned here rather than inside each component so the sync bar's own refresh and any
 * future view share one answer. The main process has its own focus signal (it drives
 * the poll rate); this one only decides what the renderer bothers to read.
 */
const windowFocused = ref(true)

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
  window.removeEventListener('focus', onFocus)
  window.removeEventListener('blur', onBlur)
  window.removeEventListener(RENDERER_EVENT_NAMES.navigate, onAppNavigate)
  window.removeEventListener(RENDERER_EVENT_NAMES.playSound, onAppPlaySound)
})

const showOnboarding = computed(
  () => !credentials.loading.value && !credentials.configured.value && !skippedSetup.value,
)

/**
 * Loads the domain list as soon as there is a key to load it with.
 *
 * Without this the inbox's "no receiving channel" bar could never fire: the list
 * was only ever fetched when the user opened the domain page, so a normal launch
 * had `hasReceivingChannel === null` (unknown) and showed nothing. A-11 requires
 * that bar to appear when there is no channel, so the list has to be read on
 * startup, and again after a key is added.
 *
 * `immediate` covers the already-configured launch; the watcher covers onboarding
 * completing in this same session.
 */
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

/** Re-opens the only credential surface this task builds. */
function openCredentialSetup(): void {
  skippedSetup.value = false
}

function openInbox(): void {
  composeSession.value = null
  openMailId.value = null
  view.value = 'inbox'
}

/**
 * Switches to the domain page.
 *
 * The page refreshes itself on mount (`Domains.vue`), so doing it here as well
 * would fire two requests for one navigation. Startup is covered separately by the
 * watcher above.
 */
function openDomains(): void {
  composeSession.value = null
  view.value = 'domains'
}

/**
 * Switches to the identity page.
 *
 * No refresh here for the same reason `openDomains` has none: `Identities.vue`
 * refreshes on mount, and doing both would fire two requests for one navigation.
 * The page also reads the shared domain store, which the startup watcher and the
 * domain page already keep current.
 */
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

/**
 * Opens one mail.
 *
 * The detail replaces the inbox in the single content slot rather than stacking beside it: the
 * window is 1280px wide at its largest, and a side-by-side pane would leave the mail body about
 * 500px — narrower than most newsletters' own layout. §5.2 also puts the raw-header panel and the
 * attachment list on this page, both of which want the full width.
 *
 * The id is kept in `openMailId` rather than the route, for the same reason the two views are not
 * a router: there is no history to preserve, and "close" is one assignment.
 */
function onOpenMail(payload: { id: string }): void {
  openMailId.value = payload.id
}

/** Back to the list. The list re-reads itself on mount, so no manual refresh here. */
function closeMail(): void {
  openMailId.value = null
}
</script>

<template>
  <div v-if="credentials.loading.value" class="booting" aria-live="polite">正在启动…</div>

  <Onboarding v-else-if="showOnboarding" @configured="onConfigured" @skip="onSkip" />

  <main v-else class="shell">
    <header class="masthead">
      <div>
        <p class="eyebrow">Resend Local Mail</p>
        <h1>本地邮件工作台</h1>
      </div>
      <div class="masthead-actions">
        <nav class="view-switch" aria-label="视图">
          <button
            type="button"
            class="tab"
            :data-active="view === 'inbox' && composeSession === null"
            data-testid="tab-inbox"
            @click="openInbox"
          >
            收件箱
          </button>
          <button
            type="button"
            class="tab"
            :data-active="view === 'outbound' && composeSession === null"
            data-testid="tab-outbound"
            @click="openOutbound"
          >
            已发送
          </button>
          <button
            type="button"
            class="tab"
            :data-active="view === 'domains' && composeSession === null"
            data-testid="tab-domains"
            @click="openDomains"
          >
            域名
          </button>
          <button
            type="button"
            class="tab"
            :data-active="view === 'identities' && composeSession === null"
            data-testid="tab-identities"
            @click="openIdentities"
          >
            发件身份
          </button>
          <button
            type="button"
            class="tab"
            :data-active="view === 'settings' && composeSession === null"
            data-testid="tab-settings"
            @click="openSettings"
          >
            设置
          </button>
        </nav>
        <span class="status" :data-configured="credentials.configured.value">
          {{ credentials.configured.value ? '凭据已配置' : '凭据未配置' }}
        </span>
        <button
          type="button"
          class="compose-btn"
          data-testid="btn-compose"
          @click="openNewCompose"
        >
          写信
        </button>
      </div>
    </header>

    <!-- Runtime invalidation: the Key was accepted once but is no longer usable. -->
    <CredentialBanner />

    <!-- Global custom-sound fallback notice when the user is not on the Settings tab. -->
    <div
      v-if="settings.soundFallbackNotice.value !== null && view !== 'settings'"
      class="sound-fallback-banner"
      role="status"
      data-testid="global-sound-fallback-notice"
    >
      <span>{{ settings.soundFallbackNotice.value }}</span>
      <div class="sound-fallback-actions">
        <button type="button" class="link-btn" @click="openSettings">前往设置</button>
        <button
          type="button"
          class="link-btn"
          @click="settings.dismissSoundFallbackNotice()"
        >
          关闭
        </button>
      </div>
    </div>

    <!-- Sync state: four distinguishable outcomes plus the offline / 429 lines. -->
    <SyncStatus
      :visible="windowFocused"
      @open-domains="openDomains"
      @open-credentials="openCredentialSetup"
    />

    <!--
      One content slot, three states. The detail takes the slot rather than opening beside the
      list: see `onOpenMail` above for why, and `openMailId` for why it is not part of `view`.
    -->
    <Compose
      v-if="composeSession !== null"
      :key="composeSession.key"
      :reply-email-id="composeSession.mode === 'reply' ? composeSession.emailId : null"
      :initial-draft="composeSession.mode === 'draft' ? composeSession.draft : null"
      @close="closeCompose"
      @sent="onComposeSent"
      @open-domains="openDomains"
    />

    <MailDetail
      v-else-if="view === 'inbox' && openMailId !== null"
      :key="openMailId"
      :mail-id="openMailId"
      @close="closeMail"
      @reply="openReplyCompose"
    />

    <InboxPane
      v-else-if="view === 'inbox'"
      :configured="credentials.configured.value"
      :receiving="domains.hasReceivingChannel.value"
      :sync-state="sync.report.value?.state ?? null"
      :mail-count="sync.report.value?.mailCount ?? null"
      @configure="openCredentialSetup"
      @open-domains="openDomains"
      @open="onOpenMail"
    />

    <Outbound v-else-if="view === 'outbound'" @open-draft="openDraftCompose" />

    <Identities
      v-else-if="view === 'identities'"
      @configure-credentials="openCredentialSetup"
      @open-domains="openDomains"
    />

    <Settings v-else-if="view === 'settings'" @configure-credentials="openCredentialSetup" />

    <Domains v-else @configure-credentials="openCredentialSetup" />
  </main>
</template>

<style scoped>
.booting {
  display: grid;
  place-items: center;
  min-height: 100vh;
  color: #5a6b8c;
  font-size: 14px;
}

.shell {
  max-width: 980px;
  margin: 0 auto;
  padding: 48px 40px;
  color: #1d2330;
}

.masthead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 28px;
}

.eyebrow {
  margin: 0 0 6px;
  color: #5a6b8c;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: 28px;
  font-weight: 600;
}

.masthead-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
}

.view-switch {
  display: inline-flex;
  border: 1px solid #d8dfeb;
  border-radius: 999px;
  padding: 2px;
  background: #ffffff;
}

.tab {
  border: 0;
  border-radius: 999px;
  padding: 5px 14px;
  background: none;
  color: #5a6b8c;
  font-size: 12px;
  cursor: pointer;
}

.tab[data-active='true'] {
  background: #4c7ce0;
  color: #ffffff;
}

.status {
  padding: 5px 12px;
  border: 1px solid #d8dfeb;
  border-radius: 999px;
  background: #ffffff;
  color: #5a6b8c;
  font-size: 12px;
}

.status[data-configured='true'] {
  border-color: #bfe0c8;
  background: #f0fbf3;
  color: #2f6b45;
}

.compose-btn {
  padding: 6px 14px;
  border: 1px solid #3c6bd4;
  border-radius: 999px;
  background: #4c7ce0;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.sound-fallback-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 10px 14px;
  border: 1px solid #efd59a;
  border-radius: 8px;
  background: #fff9eb;
  color: #7c5800;
  font-size: 13px;
}

.sound-fallback-actions {
  display: flex;
  gap: 10px;
}

.link-btn {
  border: 0;
  padding: 0;
  background: none;
  color: #3c6bd4;
  font-size: 12px;
  cursor: pointer;
}
</style>
