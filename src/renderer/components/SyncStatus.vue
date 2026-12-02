<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { syncBar } from './sync-status'
import { useSync } from '../stores/sync'

const props = withDefaults(
  defineProps<{
    /** Whether the window is focused, so the bar stops its own timer when it is not. */
    visible: boolean
    /** `compact`: sidebar bottom pill; `alert`: top workspace warning strip on failures/gaps. */
    mode?: 'compact' | 'alert'
    /** Whether the host sidebar is collapsed (only affects `compact` mode). */
    collapsed?: boolean
  }>(),
  {
    mode: 'compact',
    collapsed: false,
  },
)

const emit = defineEmits<{
  (event: 'open-domains'): void
  (event: 'open-credentials'): void
}>()

const store = useSync()

const REFRESH_MS = 5_000
let timer: ReturnType<typeof setInterval> | null = null
const detailOpen = ref(false)

const bar = computed(() => (store.report.value === null ? null : syncBar(store.report.value)))

const isAlertState = computed(() => {
  if (bar.value === null) return false
  return (
    bar.value.tone === 'warning' ||
    bar.value.gap ||
    bar.value.countdown !== null ||
    bar.value.offline ||
    bar.value.credentials
  )
})

const compactText = computed(() => {
  if (bar.value === null) return ''
  if (bar.value.tone === 'ok') {
    const count = store.report.value?.mailCount ?? 0
    return `已同步 · ${String(count)} 封`
  }
  if (bar.value.tone === 'progress') return '同步中…'
  if (bar.value.tone === 'muted') return '尚未同步'
  if (bar.value.credentials) return '凭据不可用'
  if (bar.value.offline) return '离线已暂停'
  if (bar.value.retry) return '限流稍后继续'
  if (store.report.value?.receiving === false) return '收件通道未开启'
  return '同步异常'
})

function startTimer(): void {
  stopTimer()
  if (props.mode !== 'compact') return
  timer = setInterval(() => void store.refresh(), REFRESH_MS)
}

function stopTimer(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

onMounted(() => {
  if (props.mode !== 'compact') return
  void store.refresh()
  if (props.visible) startTimer()
})

onBeforeUnmount(stopTimer)

watch(
  () => props.visible,
  (visible) => {
    if (props.mode !== 'compact') return
    if (visible) {
      void store.refresh()
      startTimer()
      return
    }
    stopTimer()
  },
)
</script>

<template>
  <!-- Compact sidebar pill (always first in DOM so `[data-testid^="sync-"]` resolves here). -->
  <div
    v-if="mode === 'compact' && bar !== null"
    class="sync-compact"
    :class="{ 'is-collapsed': collapsed, 'is-danger': bar.credentials || bar.action === 'retry' }"
    :data-tone="bar.tone"
    :data-testid="`sync-${bar.tone}`"
    role="status"
    aria-live="polite"
    @mouseenter="detailOpen = true"
    @mouseleave="detailOpen = false"
  >
    <button
      type="button"
      class="sync-trigger"
      :title="bar.detail ?? bar.label"
      @click="detailOpen = !detailOpen"
    >
      <span class="sync-dot" aria-hidden="true"></span>
      <span class="sync-label" :class="{ 'sr-only': collapsed }" data-testid="sync-label">
        {{ compactText }}
      </span>
    </button>

    <button
      type="button"
      class="sync-refresh m3-button m3-button--text"
      :class="{ spinning: store.busy.value || bar.tone === 'progress' }"
      :disabled="store.busy.value"
      aria-label="立即同步"
      title="立即同步"
      data-testid="sync-run"
      @click="store.run()"
    >
      <AppIcon name="refresh" />
    </button>

    <Transition name="m3-popover">
      <div v-if="detailOpen" class="sync-popover" role="tooltip">
        <p class="popover-title">{{ bar.label }}</p>
        <p v-if="bar.detail !== null" class="popover-detail" data-testid="sync-detail">
          {{ bar.detail }}
        </p>
        <p v-if="bar.gapText !== null" class="popover-gap">{{ bar.gapText }}</p>
      </div>
    </Transition>
  </div>

  <!-- Alert strip at the top of the main workspace (rendered only when attention is needed). -->
  <section
    v-else-if="mode === 'alert' && bar !== null && isAlertState"
    class="alert-bar m3-fade-in"
    :class="{ 'alert-danger': bar.credentials || bar.action === 'retry' }"
    data-testid="alert-sync-banner"
    role="status"
    aria-live="polite"
  >
    <AppIcon name="warning" />
    <div class="alert-text">
      <p class="alert-label">{{ bar.label }}</p>
      <p v-if="bar.detail !== null" class="alert-detail">{{ bar.detail }}</p>
      <p v-if="bar.gapText !== null" class="alert-gap" data-testid="sync-gap">{{ bar.gapText }}</p>
    </div>

    <span v-if="bar.countdown !== null" class="alert-countdown" data-testid="sync-countdown">
      {{ bar.countdown }}
    </span>

    <button
      v-if="bar.action === 'open-domains'"
      type="button"
      class="alert-action m3-button m3-button--text"
      data-testid="sync-open-domains"
      @click="emit('open-domains')"
    >
      去配置域名
    </button>
    <button
      v-else-if="bar.action === 'open-credentials'"
      type="button"
      class="alert-action m3-button m3-button--text"
      data-testid="sync-open-credentials"
      @click="emit('open-credentials')"
    >
      去填 Key
    </button>
    <button
      v-else-if="bar.action === 'retry'"
      type="button"
      class="alert-action m3-button m3-button--text"
      data-testid="sync-retry"
      @click="store.run()"
    >
      重试
    </button>
  </section>
</template>

<style scoped>
.sync-compact {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 36px;
  padding: 4px 6px 4px 10px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container);
  color: var(--md-text-secondary);
  font-size: 12px;
}

.sync-compact.is-collapsed {
  justify-content: center;
  padding: 4px;
  gap: 2px;
}

.sync-compact[data-tone='ok'] {
  color: var(--md-success-text);
  background: color-mix(in srgb, var(--md-success-bg) 72%, transparent);
}

.sync-compact[data-tone='progress'] {
  color: var(--md-info-text);
  background: color-mix(in srgb, var(--md-info-bg) 72%, transparent);
}

.sync-compact[data-tone='warning'] {
  color: var(--md-warning-text);
  background: color-mix(in srgb, var(--md-warning-bg) 78%, transparent);
}

.sync-compact.is-danger {
  color: var(--md-danger-text);
  background: color-mix(in srgb, var(--md-danger-bg) 78%, transparent);
}

.sync-trigger {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.sync-compact.is-collapsed .sync-trigger {
  flex: 0 0 auto;
  padding: 2px;
}

.sync-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.sync-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.sync-refresh {
  width: 26px;
  min-height: 26px;
  padding: 0;
  color: inherit;
  flex: none;
}

.sync-refresh .app-icon {
  width: 15px;
  height: 15px;
}

.sync-refresh.spinning .app-icon {
  animation: m3-spin 1s linear infinite;
}

.sync-popover {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 40;
  width: 236px;
  padding: 10px 12px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-input);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, none);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.16);
  color: var(--md-text-primary);
}

.popover-title {
  margin: 0;
  font-size: 12px;
  font-weight: 650;
}

.popover-detail,
.popover-gap {
  margin: 4px 0 0;
  color: var(--md-text-secondary);
  font-size: 11px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.popover-gap {
  color: var(--md-warning-text);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.alert-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 10px 14px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: color-mix(in srgb, var(--md-warning-bg) 82%, transparent);
  color: var(--md-warning-text);
  backdrop-filter: var(--md-glass-filter, none);
}

.alert-bar.alert-danger {
  background: color-mix(in srgb, var(--md-danger-bg) 82%, transparent);
  color: var(--md-danger-text);
}

.alert-text {
  flex: 1;
  min-width: 0;
}

.alert-label {
  margin: 0;
  font-weight: 650;
}

.alert-detail,
.alert-gap,
.alert-countdown {
  margin: 2px 0 0;
  font-size: 12px;
}

.alert-action {
  flex: none;
  min-height: 30px;
  padding: 4px 12px;
  color: inherit;
}
</style>
