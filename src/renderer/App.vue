<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './components/AppIcon.vue'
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
import { useAppearance } from './stores/appearance'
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
const { resolvedTheme, toggleTheme } = useAppearance()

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

// Let the new page mount in the same update while the entrance animation plays.
function leaveView(_element: Element, done: () => void): void {
  done()
}
</script>

<template>
  <div v-if="credentials.loading.value" class="booting" aria-live="polite">正在启动…</div>

  <Onboarding v-else-if="showOnboarding" @configured="onConfigured" @skip="onSkip" />

  <main v-else class="shell">
    <header class="masthead">
      <div class="brand">
        <span class="brand-mark"><AppIcon name="mail" /></span>
        <span>Resend Local Mail</span>
      </div>
      <nav class="view-switch" aria-label="视图">
        <button
          type="button"
          class="tab"
          :data-active="view === 'inbox' && composeSession === null"
          data-testid="tab-inbox"
          @click="openInbox"
        >
          <AppIcon name="inbox" />
          收件箱
        </button>
        <button
          type="button"
          class="tab"
          :data-active="view === 'outbound' && composeSession === null"
          data-testid="tab-outbound"
          @click="openOutbound"
        >
          <AppIcon name="send" />
          已发送
        </button>
        <button
          type="button"
          class="tab"
          :data-active="view === 'domains' && composeSession === null"
          data-testid="tab-domains"
          @click="openDomains"
        >
          <AppIcon name="globe" />
          域名
        </button>
        <button
          type="button"
          class="tab"
          :data-active="view === 'identities' && composeSession === null"
          data-testid="tab-identities"
          @click="openIdentities"
        >
          <AppIcon name="identity" />
          发件身份
        </button>
        <button
          type="button"
          class="tab"
          :data-active="view === 'settings' && composeSession === null"
          data-testid="tab-settings"
          @click="openSettings"
        >
          <AppIcon name="settings" />
          设置
        </button>
      </nav>
      <div class="masthead-actions">
        <span class="status" :data-configured="credentials.configured.value">
          <span class="status-dot" aria-hidden="true"></span>
          {{ credentials.configured.value ? '凭据已配置' : '凭据未配置' }}
        </span>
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
        <button
          type="button"
          class="compose-btn m3-button"
          data-testid="btn-compose"
          @click="openNewCompose"
        >
          <AppIcon name="edit" />
          写信
        </button>
      </div>
    </header>

    <div class="shell-content">
      <!-- Runtime invalidation: the Key was accepted once but is no longer usable. -->
      <CredentialBanner />

      <!-- Global custom-sound fallback notice when the user is not on the Settings tab. -->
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
      <Transition name="m3-view" mode="out-in" @leave="leaveView">
        <Compose
          v-if="composeSession !== null"
          :key="composeSession.key"
          class="m3-workspace"
          :reply-email-id="composeSession.mode === 'reply' ? composeSession.emailId : null"
          :initial-draft="composeSession.mode === 'draft' ? composeSession.draft : null"
          @close="closeCompose"
          @sent="onComposeSent"
          @open-domains="openDomains"
        />

        <MailDetail
          v-else-if="view === 'inbox' && openMailId !== null"
          :key="openMailId"
          class="m3-workspace"
          :mail-id="openMailId"
          @close="closeMail"
          @reply="openReplyCompose"
        />

        <InboxPane
          v-else-if="view === 'inbox'"
          class="m3-workspace"
          :configured="credentials.configured.value"
          :receiving="domains.hasReceivingChannel.value"
          :sync-state="sync.report.value?.state ?? null"
          :mail-count="sync.report.value?.mailCount ?? null"
          @configure="openCredentialSetup"
          @open-domains="openDomains"
          @open="onOpenMail"
        />

        <Outbound v-else-if="view === 'outbound'" class="m3-workspace" @open-draft="openDraftCompose" />

        <Identities
          v-else-if="view === 'identities'"
          class="m3-workspace"
          @configure-credentials="openCredentialSetup"
          @open-domains="openDomains"
        />

        <Settings v-else-if="view === 'settings'" class="m3-workspace" @configure-credentials="openCredentialSetup" />

        <Domains v-else class="m3-workspace" @configure-credentials="openCredentialSetup" />
      </Transition>
    </div>
  </main>
</template>

<style scoped>
.booting {
  display: grid;
  place-items: center;
  min-height: 100vh;
  color: var(--md-text-secondary);
}

.masthead {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 16px;
  height: 60px;
  padding: 0 clamp(20px, 3vw, 44px);
  background: var(--md-topbar);
  backdrop-filter: var(--md-glass-filter, none);
}

.brand, .masthead-actions, .view-switch { display: flex; align-items: center; }
.brand { gap: 10px; font-size: 17px; font-weight: 650; white-space: nowrap; }
.brand-mark {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: var(--md-radius-input);
  background: var(--md-primary);
  color: var(--md-on-primary);
}

.masthead-actions { justify-self: end; gap: 8px; white-space: nowrap; }

.view-switch { gap: 3px; white-space: nowrap; }
.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 11px;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.tab .app-icon { width: 17px; height: 17px; }
.tab:hover { background: var(--md-surface-container); }
.tab:active { background: var(--md-surface-container-high); }
.tab[data-active='true'] {
  background: var(--md-primary-container);
  color: var(--md-on-primary-container);
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--md-radius-pill);
  background: var(--md-neutral-bg);
  color: var(--md-neutral-text);
  font-size: 12px;
}

.status[data-configured='true'] { background: var(--md-success-bg); color: var(--md-success-text); }
.status-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.theme-toggle { width: 38px; min-height: 38px; padding: 0; color: var(--md-text-secondary); }
.compose-btn {
  min-height: 42px;
  border-radius: var(--md-radius-panel);
  background: var(--md-primary-container);
  color: var(--md-on-primary-container);
}

.shell-content {
  max-width: calc(var(--md-canvas-layout) + 48px);
  margin: 0 auto;
  padding: 20px 24px 36px;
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

.sound-fallback-actions { display: flex; gap: 4px; flex: none; }
.sound-fallback-actions button { color: inherit; }

@media (max-width: 830px) {
  .masthead { grid-template-columns: auto 1fr auto; gap: 8px; padding-inline: 12px; }
  .view-switch { justify-content: center; }
  .tab { padding-inline: 8px; }
  .tab .app-icon, .brand > span:last-child { display: none; }
}
</style>
