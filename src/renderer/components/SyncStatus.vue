<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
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
    class="bar"
    :data-tone="bar.tone"
    :data-testid="`sync-${bar.tone}`"
    role="status"
    aria-live="polite"
  >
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
      class="action"
      data-testid="sync-open-domains"
      @click="emit('open-domains')"
    >
      去配置域名
    </button>
    <button
      v-else-if="bar.action === 'open-credentials'"
      type="button"
      class="action"
      data-testid="sync-open-credentials"
      @click="emit('open-credentials')"
    >
      去填 Key
    </button>
    <button
      v-else-if="bar.action === 'retry'"
      type="button"
      class="action"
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
      class="run"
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
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 20px;
  padding: 12px 16px;
  border: 1px solid #d8dfeb;
  border-radius: 10px;
  background: #ffffff;
}

.bar[data-tone='ok'] {
  border-color: #bfe0c8;
  background: #f4fcf6;
}

.bar[data-tone='progress'] {
  border-color: #c6d0e0;
  background: #f6f8fc;
}

.bar[data-tone='warning'] {
  border-color: #f1d9a8;
  background: #fff8e8;
}

.text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.label {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: #2f3a4d;
}

.detail {
  margin: 0;
  font-size: 12px;
  color: #6b788f;
}

.gap {
  margin: 2px 0 0;
  font-size: 12px;
  color: #8a6a1f;
}

.countdown {
  font-size: 12px;
  color: #8a6a1f;
  font-variant-numeric: tabular-nums;
}

button {
  flex: none;
  border-radius: 7px;
  font-size: 12px;
  cursor: pointer;
}

button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.action {
  padding: 5px 12px;
  border: 1px solid #d9c391;
  background: #ffffff;
  color: #7a5a15;
}

.run {
  padding: 5px 12px;
  border: 1px solid #c6d0e0;
  background: #ffffff;
  color: #3a465c;
}
</style>
