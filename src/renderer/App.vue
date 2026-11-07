<script setup lang="ts">
import { computed } from 'vue'
import { flattenApiNames } from '../shared/ipc'

const api = window.api
const channelNames = computed(() =>
  api ? flattenApiNames(api as unknown as Record<string, unknown>) : [],
)

// These two stay `undefined` only when the renderer really has no Node access.
const requireType = typeof (globalThis as Record<string, unknown>)['require']
const processType = typeof (globalThis as Record<string, unknown>)['process']
</script>

<template>
  <main class="shell">
    <p class="eyebrow">Resend Local Mail · 骨架占位页</p>
    <h1>本地邮件工作台</h1>
    <p class="lede">
      壳已启动。白名单 IPC、脱敏日志与单实例锁随窗口一起就位，业务页面由后续任务填入。
    </p>

    <section class="panel" aria-labelledby="probe-title">
      <h2 id="probe-title">渲染进程诊断</h2>
      <dl class="probe">
        <dt>typeof require</dt>
        <dd id="probe-require">{{ requireType }}</dd>
        <dt>typeof process</dt>
        <dd id="probe-process">{{ processType }}</dd>
        <dt>window.api</dt>
        <dd id="probe-api">{{ api ? '已加载' : '缺失' }}</dd>
        <dt>白名单通道</dt>
        <dd id="probe-channels">{{ channelNames.length }} 条</dd>
      </dl>
      <p class="hint">前三项若不为 <code>undefined</code> / <code>已加载</code>，说明安全基线被破坏。</p>
    </section>
  </main>
</template>

<style scoped>
.shell {
  max-width: 720px;
  margin: 0 auto;
  padding: 64px 40px;
  color: #1d2330;
}

.eyebrow {
  margin: 0 0 8px;
  color: #5a6b8c;
  font-size: 13px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: 32px;
  font-weight: 600;
}

.lede {
  margin: 12px 0 32px;
  max-width: 560px;
  color: #4b566b;
  font-size: 15px;
  line-height: 1.7;
}

.panel {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 24px 28px;
  box-shadow: 0 1px 0 #e7ecf4;
}

h2 {
  margin: 0 0 16px;
  font-size: 16px;
  font-weight: 600;
}

.probe {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 10px 24px;
  margin: 0;
  font-size: 14px;
}

.probe dt {
  color: #5a6b8c;
}

.probe dd {
  margin: 0;
  font-family: ui-monospace, 'Cascadia Mono', monospace;
}

.hint {
  margin: 20px 0 0;
  color: #6b788f;
  font-size: 13px;
}

code {
  background: #f0f4fa;
  border-radius: 4px;
  padding: 1px 5px;
  font-family: ui-monospace, 'Cascadia Mono', monospace;
  font-size: 12px;
}
</style>
