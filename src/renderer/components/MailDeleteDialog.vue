<script setup lang="ts">
import { onMounted, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import { useMail } from '../stores/mail'
import { showToast } from '../stores/context-menu'

const props = defineProps<{ target: { id: string } | { count: number } }>()
const emit = defineEmits<{ cancel: []; deleted: [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const busy = ref(false)
const failure = ref<string | null>(null)
const mail = useMail()

onMounted(() => dialog.value?.showModal())

function cancel(): void {
  if (!busy.value) emit('cancel')
}

function clickBackdrop(event: MouseEvent): void {
  const rect = dialog.value?.getBoundingClientRect()
  if (rect && (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom)) cancel()
}

async function confirm(): Promise<void> {
  if (busy.value) return
  busy.value = true
  failure.value = null
  try {
    if ('id' in props.target) {
      const outcome = await mail.permanentDelete(props.target.id)
      if (!outcome.ok) {
        failure.value = mail.actionError.value
        return
      }
      showToast('已彻底删除邮件')
    } else {
      const outcome = await mail.emptyTrash()
      if (!outcome.ok) {
        failure.value = mail.actionError.value
        return
      }
      showToast(`已清空回收站（共 ${String(outcome.deletedCount)} 封）`)
    }
    emit('deleted')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="m3-dialog-card trash-dialog" aria-labelledby="delete-title"
      :data-testid="'id' in target ? 'permanent-delete-dialog' : 'empty-trash-dialog'"
      @cancel.prevent="cancel"
      @click.self="clickBackdrop">
      <h3 id="delete-title">{{ 'id' in target ? '确认彻底删除这封邮件？' : '确认清空回收站？' }}</h3>
      <p class="trash-dialog-desc">
        {{ 'id' in target ? '将彻底删除这封邮件及其本地附件' : `将彻底删除回收站里的全部 ${target.count} 封邮件及其本地附件` }}，此后同步也不会再重新拉取，此操作不可撤销。
      </p>
      <p v-if="failure" role="alert">{{ failure }}</p>
      <div class="trash-dialog-actions">
        <button type="button" class="m3-button m3-button--text" autofocus :disabled="busy" @click="cancel">取消</button>
        <button type="button" class="m3-button danger-confirm-btn" :disabled="busy"
          :data-testid="'id' in target ? 'permanent-delete-confirm' : 'mail-empty-trash-confirm'" @click="confirm">
          <AppIcon v-if="busy" name="refresh" class="spinner" />
          {{ 'id' in target ? (busy ? '正在删除…' : '确认彻底删除') : (busy ? '正在清空并整理空间…' : '确认清空') }}
        </button>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.trash-dialog::backdrop {
  background: rgb(0 0 0 / 48%);
  backdrop-filter: blur(4px);
}
.spinner { animation: spin 0.85s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.trash-dialog {
  width: min(440px, calc(100% - 48px));
  color: var(--md-text-primary);
  padding: 22px 24px;
  border: 1px solid var(--md-glass-border, var(--md-hairline));
  border-radius: var(--md-radius-workspace);
  background: var(--md-popover-bg, var(--md-surface-workspace));
  backdrop-filter: var(--md-glass-filter, none);
  box-shadow: 0 18px 42px rgb(0 0 0 / 26%);
}

.trash-dialog h3 {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}

.trash-dialog-desc {
  margin: 10px 0 0;
  color: var(--md-text-secondary);
  font-size: 13px;
  line-height: 1.55;
}

.trash-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.danger-confirm-btn {
  background: var(--md-danger-text);
  color: #ffffff;
}
</style>
