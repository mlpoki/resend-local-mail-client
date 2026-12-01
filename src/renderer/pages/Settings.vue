<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { SETTINGS_RANGES } from '../../shared/settings'
import type { NotifySound } from '../../shared/schemas/settings'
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
    <header class="page-head">
      <div>
        <h2>设置</h2>
        <p class="subtitle">同步频率、系统托盘驻留、来信桌面通知与开机自启。</p>
      </div>
    </header>

    <p v-if="store.error.value !== null" class="banner error" role="alert" data-testid="settings-error">
      {{ store.error.value }}
    </p>

    <section class="card">
      <h3>同步与轮询</h3>
      <div class="field-row">
        <label for="poll-visible">前台可见轮询间隔（秒）</label>
        <input
          id="poll-visible"
          v-model.number="pollVisibleDraft"
          type="number"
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
          :min="SETTINGS_RANGES.pollBackgroundSeconds.min"
          :max="SETTINGS_RANGES.pollBackgroundSeconds.max"
          data-testid="input-poll-background"
        />
        <span class="hint">范围 0–1800 秒，默认 60 秒；设为 0 表示失焦不轮询</span>
      </div>

      <div class="actions">
        <button
          type="button"
          class="btn primary"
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
          class="btn"
          :disabled="store.saving.value"
          data-testid="btn-pick-sound"
          @click="store.pickSound()"
        >
          选择音频文件
        </button>

        <button
          type="button"
          class="btn"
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
        class="banner warn"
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
          class="btn"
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
.settings-page {
  display: grid;
  gap: 16px;
}

.page-head h2 {
  margin: 0 0 4px;
  font-size: 20px;
}

.subtitle {
  margin: 0;
  color: #5a6b8c;
  font-size: 13px;
}

.card {
  display: grid;
  gap: 10px;
  padding: 16px;
  border: 1px solid #d8dfeb;
  border-radius: 10px;
  background: #ffffff;
}

.card h3 {
  margin: 0 0 4px;
  font-size: 15px;
}

.card.muted {
  background: #f9fafc;
}

.card ul {
  margin: 0;
  padding-left: 18px;
  color: #4f5d75;
  font-size: 13px;
  display: grid;
  gap: 4px;
}

.field-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}

.field-row input,
.field-row select {
  padding: 6px 10px;
  border: 1px solid #cfd7e6;
  border-radius: 6px;
  font-size: 13px;
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}

.hint {
  margin: 0;
  color: #5a6b8c;
  font-size: 12px;
}

.actions {
  display: flex;
  gap: 10px;
}

.btn {
  padding: 6px 12px;
  border: 1px solid #cfd7e6;
  border-radius: 6px;
  background: #ffffff;
  color: #1d2330;
  font-size: 13px;
  cursor: pointer;
}

.btn.primary {
  border-color: #3c6bd4;
  background: #4c7ce0;
  color: #ffffff;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.banner {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 13px;
}

.banner.error {
  border: 1px solid #f0b7b7;
  background: #fff3f3;
  color: #9e2a2b;
}

.banner.warn {
  border: 1px solid #efd59a;
  background: #fff9eb;
  color: #7c5800;
}
</style>
