<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { SETTINGS_RANGES } from '../../shared/settings'
import type { NotifySound } from '../../shared/schemas/settings'
import AppearanceSettings from '../components/AppearanceSettings.vue'
import { useSettings } from '../stores/settings'

const emit = defineEmits<{
  (event: 'configure-credentials'): void
}>()

const store = useSettings()

const pollVisibleDraft = ref<number>(store.settings.value.pollVisibleSeconds)
const pollBackgroundDraft = ref<number>(store.settings.value.pollBackgroundSeconds)

watch(
  () => store.settings.value,
  (next) => {
    pollVisibleDraft.value = next.pollVisibleSeconds
    pollBackgroundDraft.value = next.pollBackgroundSeconds
  },
  { deep: true },
)

onMounted(() => {
  void store.refresh()
})

async function savePolling(): Promise<void> {
  const next = await store.update({
    pollVisibleSeconds: Number(pollVisibleDraft.value),
    pollBackgroundSeconds: Number(pollBackgroundDraft.value),
  })
  if (next !== null) {
    pollVisibleDraft.value = next.pollVisibleSeconds
    pollBackgroundDraft.value = next.pollBackgroundSeconds
  }
}

async function onToggle(
  field:
    | 'syncOnLaunch'
    | 'dailyFullScan'
    | 'closeToTray'
    | 'launchOnStartup'
    | 'notifyOnNewMail'
    | 'notifyOnlyWhenHidden',
  event: Event,
): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  await store.update({ [field]: checked })
}

async function onSoundChange(event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement
  const value = select.value as NotifySound
  const applied = await store.selectNotifySound(value)
  if (!applied) {
    select.value = store.settings.value.notifySound
  }
}
</script>

<template>
  <section class="settings-page" data-testid="settings-page">
    <header class="m3-page-head">
      <h2>设置</h2>
    </header>

    <p v-if="store.error.value !== null" class="banner error m3-fade-in" role="alert" data-testid="settings-error">
      {{ store.error.value }}
    </p>

    <AppearanceSettings />

    <section class="card">
      <h3>同步与轮询</h3>
      <div class="field-row">
        <label for="poll-visible">前台可见轮询间隔（秒）</label>
        <input
          id="poll-visible"
          v-model.number="pollVisibleDraft"
          type="number"
          class="m3-input"
          :min="SETTINGS_RANGES.pollVisibleSeconds.min"
          :max="SETTINGS_RANGES.pollVisibleSeconds.max"
          data-testid="input-poll-visible"
        />
        <span class="hint">范围 10–600 秒，默认 10 秒</span>
      </div>

      <div class="field-row">
        <label for="poll-background">后台 / 托盘轮询间隔（秒）</label>
        <input
          id="poll-background"
          v-model.number="pollBackgroundDraft"
          type="number"
          class="m3-input"
          :min="SETTINGS_RANGES.pollBackgroundSeconds.min"
          :max="SETTINGS_RANGES.pollBackgroundSeconds.max"
          data-testid="input-poll-background"
        />
        <span class="hint">范围 0–1800 秒，默认 60 秒；设为 0 表示失焦不轮询</span>
      </div>

      <div class="actions">
        <button
          type="button"
          class="m3-button m3-button--filled"
          :disabled="store.saving.value"
          data-testid="btn-save-polling"
          @click="savePolling"
        >
          保存轮询间隔
        </button>
      </div>

      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.syncOnLaunch"
          data-testid="toggle-sync-on-launch"
          @change="onToggle('syncOnLaunch', $event)"
        />
        <span>启动时立即同步一次</span>
      </label>

      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.dailyFullScan"
          data-testid="toggle-daily-full-scan"
          @change="onToggle('dailyFullScan', $event)"
        />
        <span>每日一次全量补偿扫描</span>
      </label>
    </section>

    <section class="card">
      <h3>托盘驻留与开机自启</h3>
      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.closeToTray"
          data-testid="toggle-close-to-tray"
          @change="onToggle('closeToTray', $event)"
        />
        <span>关闭窗口时最小化到系统托盘（不退出进程，保持后台收信与提醒）</span>
      </label>

      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.launchOnStartup"
          data-testid="toggle-launch-on-startup"
          @change="onToggle('launchOnStartup', $event)"
        />
        <span>开机自动启动（仅 Windows 打包安装版生效，开发模式下不写注册表）</span>
      </label>
    </section>

    <section class="card">
      <h3>来信桌面通知与音效</h3>
      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.notifyOnNewMail"
          data-testid="toggle-notify-on-new-mail"
          @change="onToggle('notifyOnNewMail', $event)"
        />
        <span>收到新邮件时发送 Windows 桌面通知（一轮同步多封时合并为一条汇总通知）</span>
      </label>

      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="store.settings.value.notifyOnlyWhenHidden"
          data-testid="toggle-notify-only-when-hidden"
          @change="onToggle('notifyOnlyWhenHidden', $event)"
        />
        <span>仅当窗口处于后台或隐藏时弹出通知</span>
      </label>

      <div class="field-row">
        <label for="notify-sound">提示音效</label>
        <select
          id="notify-sound"
          class="m3-input"
          :value="store.settings.value.notifySound"
          data-testid="select-notify-sound"
          @change="onSoundChange"
        >
          <option value="off">关闭</option>
          <option value="system">系统提示音</option>
          <option value="custom">自定义音频文件</option>
        </select>

        <button
          type="button"
          class="m3-button"
          :disabled="store.saving.value"
          data-testid="btn-pick-sound"
          @click="store.pickSound()"
        >
          选择音频文件
        </button>

        <button
          type="button"
          class="m3-button"
          :disabled="store.settings.value.notifySound === 'off'"
          data-testid="btn-preview-sound"
          @click="store.previewSound()"
        >
          试听
        </button>
      </div>

      <p class="hint" data-testid="custom-sound-filename">
        当前自定义音频：{{
          store.soundFilename.value ??
          (store.settings.value.notifySound === 'custom' ? '已配置自定义音频' : '未选择')
        }}（支持 wav / mp3 / ogg / m4a / webm / flac，最大 5 MB）
      </p>

      <p
        v-if="store.soundFallbackNotice.value !== null"
        class="banner warn m3-fade-in"
        role="status"
        data-testid="sound-fallback-notice"
      >
        {{ store.soundFallbackNotice.value }}
      </p>
    </section>

    <section class="card">
      <h3>凭据管理</h3>
      <p class="hint">若需更换或重新配置 Resend API Key，可重新打开凭据配置页。</p>
      <div class="actions">
        <button
          type="button"
          class="m3-button"
          data-testid="btn-reconfigure-credentials"
          @click="emit('configure-credentials')"
        >
          重新配置 API Key
        </button>
      </div>
    </section>

    <section class="card muted" data-testid="settings-known-limitations">
      <h3>已知限制说明</h3>
      <ul>
        <li>Windows「专注助手 / 勿扰模式」开启时会拦截系统 Toast 通知，应用无法绕过。</li>
        <li>应用完全退出后不会收到新邮件通知；仅在托盘常驻或已开启开机自启并运行时可接收通知。</li>
        <li>开发（dev）模式下系统通知可能显示为 "Electron"，实际应用名与图标以打包安装包为准。</li>
      </ul>
    </section>
  </section>
</template>

<style scoped>
.card {
  margin-top: 14px;
  padding: 18px 20px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container-low);
}
.card h3 { margin: 0 0 8px; font-size: 16px; font-weight: 650; }
.card .m3-input { background: var(--md-surface-container); }
.card input[type='number'] { width: 94px; }
.card ul { margin: 6px 0 0; padding-inline-start: 20px; color: var(--md-text-secondary); }
.card li + li { margin-top: 3px; }
.field-row, .actions, .checkbox-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-top: 8px; }
.field-row label { font-weight: 600; }

.checkbox-row {
  flex-direction: row-reverse;
  justify-content: space-between;
  flex-wrap: nowrap;
  min-height: 42px;
  padding-top: 8px;
  border-top: 1px solid var(--md-hairline);
  cursor: pointer;
}
.checkbox-row input {
  position: relative;
  appearance: none;
  flex: none;
  width: 42px;
  height: 24px;
  margin: 0;
  border: 0;
  border-radius: var(--md-radius-pill);
  background: var(--md-surface-container-high);
  cursor: pointer;
  transition: background-color var(--md-motion-state);
}
.checkbox-row input::before {
  position: absolute;
  top: 5px;
  left: 5px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--md-text-secondary);
  content: '';
  transition: left var(--md-motion-state), background-color var(--md-motion-state);
}
.checkbox-row input:checked { background: var(--md-primary); }
.checkbox-row input:checked::before { left: 23px; background: var(--md-on-primary); }

.hint { margin: 6px 0 0; color: var(--md-text-secondary); font-size: 13px; }
.field-row .hint { margin: 0; }
.banner { margin: 10px 0; padding: 10px 14px; border-radius: var(--md-radius-panel); }
.banner.error { background: var(--md-danger-bg); color: var(--md-danger-text); }
.banner.warn { background: var(--md-warning-bg); color: var(--md-warning-text); }
</style>
