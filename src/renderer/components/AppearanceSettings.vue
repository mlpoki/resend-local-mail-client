<script setup lang="ts">
import { ref } from 'vue'
import AppIcon from './AppIcon.vue'
import { appearanceRanges, backgroundPresets, themeModes, useAppearance } from '../stores/appearance'

const {
  themeMode, backgroundPreset, surfaceOpacity, surfaceBlur, wallpaper, wallpaperBusy,
  setThemeMode, selectBackground, setSurfaceOpacity, setSurfaceBlur, updateWallpaper,
} = useAppearance()
const wallpaperError = ref<string | null>(null)

async function changeWallpaper(file: File | null): Promise<void> {
  wallpaperError.value = null
  try {
    await updateWallpaper(file)
  } catch {
    wallpaperError.value = file === null
      ? '无法清除本地背景，请重试。'
      : '无法保存为背景，请选择可打开的本地图片后重试。'
  }
}

function onUpload(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void changeWallpaper(file)
}
</script>

<template>
  <section class="appearance" aria-labelledby="appearance-title" data-testid="appearance-settings">
    <h3 id="appearance-title"><AppIcon name="palette" /> 外观与个性化</h3>

    <div class="appearance-row">
      <p id="theme-label" class="setting-label">主题</p>
      <div class="theme-options" role="group" aria-labelledby="theme-label">
        <button
          v-for="mode in themeModes"
          :key="mode.id"
          type="button"
          class="theme-option m3-button m3-button--text"
          :aria-pressed="themeMode === mode.id"
          :data-testid="`appearance-theme-${mode.id}`"
          @click="setThemeMode(mode.id)"
        >
          <AppIcon :name="mode.icon" />
          {{ mode.label }}
        </button>
      </div>
    </div>

    <div class="appearance-row">
      <p id="background-label" class="setting-label">背景</p>
      <div class="presets" role="group" aria-labelledby="background-label">
        <button
          v-for="preset in backgroundPresets"
          :key="preset.id"
          type="button"
          class="preset"
          :aria-pressed="backgroundPreset === preset.id"
          :disabled="wallpaperBusy"
          :data-testid="`appearance-background-${preset.id}`"
          @click="selectBackground(preset.id)"
        >
          <span class="swatch" :data-preset="preset.id" aria-hidden="true">
            <AppIcon v-if="backgroundPreset === preset.id" class="selected" name="check" />
          </span>
          <span>{{ preset.label }}</span>
        </button>
      </div>
      <div class="wallpaper-actions">
        <label class="upload m3-button">
          <input
            type="file"
            accept="image/*"
            :disabled="wallpaperBusy"
            data-testid="appearance-background-upload"
            @change="onUpload"
          />
          <AppIcon name="upload" />
          {{ wallpaperBusy ? '正在处理…' : '上传本地图片' }}
        </label>
        <button
          v-if="wallpaper !== null"
          type="button"
          class="m3-button m3-button--text"
          :aria-pressed="backgroundPreset === 'custom'"
          :disabled="wallpaperBusy"
          data-testid="appearance-background-custom"
          @click="selectBackground('custom')"
        >
          <AppIcon :name="backgroundPreset === 'custom' ? 'check' : 'image'" />
          本地图片
        </button>
        <button
          v-if="wallpaper !== null"
          type="button"
          class="m3-button m3-button--text"
          :disabled="wallpaperBusy"
          data-testid="appearance-background-clear"
          @click="changeWallpaper(null)"
        >
          清除本地图片
        </button>
      </div>
      <p v-if="wallpaperError !== null" class="m3-error m3-fade-in" role="alert">{{ wallpaperError }}</p>
    </div>

    <div class="appearance-row sliders">
      <label>
        <span>表面通透度 <output>{{ surfaceOpacity }}%</output></span>
        <input
          type="range"
          :min="appearanceRanges.opacity.min" :max="appearanceRanges.opacity.max" :value="surfaceOpacity"
          :disabled="backgroundPreset === 'none'"
          data-testid="appearance-opacity"
          @input="setSurfaceOpacity(($event.target as HTMLInputElement).valueAsNumber)"
        />
      </label>
      <label>
        <span>背景模糊度 <output>{{ surfaceBlur }} px</output></span>
        <input
          type="range"
          :min="appearanceRanges.blur.min" :max="appearanceRanges.blur.max" :value="surfaceBlur"
          :disabled="backgroundPreset === 'none'"
          data-testid="appearance-blur"
          @input="setSurfaceBlur(($event.target as HTMLInputElement).valueAsNumber)"
        />
      </label>
      <p v-if="backgroundPreset === 'none'" class="slider-hint">选择背景后可调节通透度和模糊度。</p>
    </div>
  </section>
</template>

<style scoped>
.appearance {
  padding: 18px 20px;
  border: 1px solid var(--md-hairline);
  border-radius: var(--md-radius-panel);
  background: var(--md-surface-container-low);
}
h3 { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 16px; font-weight: 650; }
h3 .app-icon { color: var(--md-primary); }
.appearance-row { margin-top: 16px; }
.setting-label { margin: 0 0 6px; color: var(--md-text-secondary); font-weight: 650; }
.theme-options { display: inline-flex; gap: 3px; padding: 3px; border-radius: var(--md-radius-pill); background: var(--md-surface-container); }
.theme-option { min-height: 34px; color: var(--md-text-secondary); }
.theme-option[aria-pressed='true'] { background: var(--md-primary-container); color: var(--md-on-primary-container); }
.theme-option .app-icon, .wallpaper-actions .app-icon { width: 17px; height: 17px; }

.presets { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; }
.preset {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 5px;
  border: 0;
  border-radius: var(--md-radius-input);
  background: transparent;
  color: var(--md-text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.preset:hover:not(:disabled) { background: var(--md-surface-container); }
.preset[aria-pressed='true'] { background: var(--md-secondary-container); color: var(--md-on-secondary-container); font-weight: 650; }
.swatch {
  display: flex;
  justify-content: flex-end;
  align-items: flex-end;
  min-height: 60px;
  padding: 6px;
  border-radius: 8px;
  background: var(--md-bg-canvas);
}
.swatch[data-preset='mist-blue'] { background: var(--wallpaper-mist-blue); }
.swatch[data-preset='warm-sand'] { background: var(--wallpaper-warm-sand); }
.swatch[data-preset='sage-dew'] { background: var(--wallpaper-sage-dew); }
.swatch[data-preset='aurora-night'] { background: var(--wallpaper-aurora-night); }
.swatch[data-preset='obsidian-glow'] { background: var(--wallpaper-obsidian-glow); }
.selected { padding: 3px; border-radius: 50%; background: var(--md-primary); color: var(--md-on-primary); }

.wallpaper-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
.wallpaper-actions button[aria-pressed='true'] { background: var(--md-secondary-container); }
.upload { position: relative; }
.upload:focus-within { outline: 2px solid var(--md-primary); outline-offset: 3px; }
.upload:has(input:disabled) { opacity: 0.55; cursor: not-allowed; }
.upload input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: inherit; }
.m3-error { margin: 6px 0 0; }

.sliders { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 24px; }
.sliders label { display: grid; gap: 6px; min-width: 0; }
.sliders label > span { display: flex; justify-content: space-between; gap: 8px; font-weight: 600; }
.sliders output { color: var(--md-text-muted); }
.sliders input { width: 100%; margin: 0; accent-color: var(--md-primary); }
.slider-hint { grid-column: 1 / -1; margin: 0; color: var(--md-text-muted); font-size: 12px; }

@media (max-width: 640px) {
  .presets { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
</style>
