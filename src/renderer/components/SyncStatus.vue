<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { syncBar } from './sync-status'
import { useSync } from '../stores/sync'

/**
 * The sync bar (B-13).
 *
 * Every "what does this say" decision lives in `sync-status.ts`, so this file is
 * layout plus one timer. Three things it deliberately does *not* do:
 *
 *  - **It does not infer a state from an error message.** The report carries the
 *    state and the code; prose is not a protocol.
 *  - **It does not claim "no mail" when there is no channel.** That distinction is
 *    what `receiving` is for, and getting it wrong is the specific lie §4.3 forbids.
 *  - **It does not poll while the window is unfocused.** The main process's scheduler
 *    decides when to *sync*; this bar's own read only matters while someone can see
 *    the result.
 */
const props = defineProps<{
  /** Whether the window is focused, so the bar stops its own timer when it is not. */
  visible: boolean
}>()

const emit = defineEmits<{
  (event: 'open-domains'): void
  (event: 'open-credentials'): void
}>()

const store = useSync()

/**
 * The bar's own refresh cadence.
 *
 * Cheap (two SQLite reads) and deliberately unrelated to the sync interval: the bar
 * reports what the *main process* did, including rounds it started on its own.
 */
const REFRESH_MS = 5_000
let timer: ReturnType<typeof setInterval> | null = null

const bar = computed(() => (store.report.value === null ? null : syncBar(store.report.value)))

function startTimer(): void {
  stopTimer()
  timer = setInterval(() => void store.refresh(), REFRESH_MS)
}

function stopTimer(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

onMounted(() => {
  void store.refresh()
  if (props.visible) startTimer()
})

onBeforeUnmount(stopTimer)

// A hidden window has no reader, and the scheduler is already the thing that keeps
// the archive current — so the bar's own timer follows visibility rather than adding
// a second source of wake-ups.
watch(
  () => props.visible,
  (visible) => {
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
  <section
    v-if="bar !== null"
    class="bar m3-fade-in"
    :data-tone="bar.tone"
    :class="{ 'bar-danger': bar.credentials || bar.action === 'retry' }"
    :data-testid="`sync-${bar.tone}`"
    role="status"
    aria-live="polite"
  >
    <AppIcon
      :name="{
        ok: 'check', progress: 'refresh', warning: 'warning', muted: 'info',
      }[bar.tone] as 'check' | 'refresh' | 'warning' | 'info'"
    />
    <div class="text">
      <p class="label" data-testid="sync-label">{{ bar.label }}</p>
      <p v-if="bar.detail !== null" class="detail" data-testid="sync-detail">{{ bar.detail }}</p>
      <!-- The gap warning is separate from the label: it is a statement about what
           cannot be verified, not about what just went wrong. -->
      <p v-if="bar.gapText !== null" class="gap" data-testid="sync-gap">{{ bar.gapText }}</p>
    </div>

    <button
      v-if="bar.action === 'open-domains'"
      type="button"
      class="action m3-button m3-button--text"
      data-testid="sync-open-domains"
      @click="emit('open-domains')"
    >
      去配置域名
    </button>
    <button
      v-else-if="bar.action === 'open-credentials'"
      type="button"
      class="action m3-button m3-button--text"
      data-testid="sync-open-credentials"
      @click="emit('open-credentials')"
    >
      去填 Key
    </button>
    <button
      v-else-if="bar.action === 'retry'"
      type="button"
      class="action m3-button m3-button--text"
      data-testid="sync-retry"
      @click="store.run()"
    >
      重试
    </button>

    <!-- A countdown is text, not a spinner: §8 asks for a number, and a number is the
         only thing the user can act on. -->
    <span v-if="bar.countdown !== null" class="countdown" data-testid="sync-countdown">
      {{ bar.countdown }}
    </span>

    <button
      type="button"
      class="run m3-button"
      :disabled="store.busy.value"
      data-testid="sync-run"
      @click="store.run()"
    >
      {{ store.busy.value ? '同步中…' : '立即同步' }}
    </button>
  </section>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 10px 16px;
  border-radius: var(--md-radius-panel);
  background: var(--md-neutral-bg);
  color: var(--md-neutral-text);
}

.bar[data-tone='ok'] { background: var(--md-success-bg); color: var(--md-success-text); }
.bar[data-tone='progress'] { background: var(--md-info-bg); color: var(--md-info-text); }
.bar[data-tone='warning'] { background: var(--md-warning-bg); color: var(--md-warning-text); }
.bar.bar-danger { background: var(--md-danger-bg); color: var(--md-danger-text); }

.text { flex: 1; min-width: 0; }
.label { margin: 0; font-weight: 650; }
.detail, .gap, .countdown { margin: 0; font-size: 12px; }
.action, .run { flex: none; padding: 4px 12px; min-height: 32px; font-size: 13px; }
.action { color: inherit; }
.run { background: color-mix(in srgb, currentColor 10%, transparent); color: inherit; }
</style>
