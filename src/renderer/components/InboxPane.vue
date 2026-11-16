<script setup lang="ts">
import { computed } from 'vue'
import MailList from './MailList.vue'
import { inboxEmptyTitle, inboxGuide } from './inbox-guide'

/**
 * Inbox shell.
 *
 * The empty state must not claim "no mail yet" while a prerequisite is missing
 * (`docs/v1-scope.md` §9). There are two prerequisites, checked in the order the
 * user can act on them, and the decision lives in `inbox-guide.ts` so it can be
 * tested: the "no receiving channel" state cannot be reached against a healthy
 * real account without changing that account's Resend configuration.
 *
 * `receiving` is `null` while the domain list is unknown (a failed refresh, or
 * before the first one). That is deliberately not treated as "no channel": a bar
 * that fires on a network error would send the user to fix something that is not
 * broken.
 */
const props = defineProps<{
  configured: boolean
  /** `true` = at least one domain canReceive, `false` = none can, `null` = unknown. */
  receiving: boolean | null
  /**
   * The last sync round's state, or `null` before the first report.
   *
   * The empty headline needs it: "已同步，还没有来信" may only be claimed after a pass
   * that actually finished with a zero count (B-13).
   */
  syncState?: 'idle' | 'syncing' | 'ok' | 'failed' | null
  /** Rows in the archive, or `null` when the report has not arrived. */
  mailCount?: number | null
}>()

const emit = defineEmits<{
  (event: 'configure'): void
  (event: 'open-domains'): void
  (event: 'open', payload: { id: string }): void
}>()

const guide = computed(() => inboxGuide(props.configured, props.receiving))
const emptyTitle = computed(() =>
  inboxEmptyTitle(
    props.configured,
    props.receiving,
    props.syncState ?? null,
    props.mailCount ?? null,
  ),
)

/**
 * Whether the empty state may be shown at all.
 *
 * An empty state is a *claim*: "there is nothing here". Once the archive holds mail,
 * showing it would be false regardless of how good the headline is — and the headline
 * cannot rescue a claim the block should not be making. While the count is unknown the
 * block stays, because "not known yet" is exactly the state a placeholder describes.
 *
 * Ticket 09's list owns the "no mail at all" question now; this block remains for the
 * prerequisites above it (no key, no channel) and for the archive that has never synced.
 * The two are kept apart deliberately: the list says "nothing matches *this filter*", which
 * is a different statement from "receiving has not started".
 */
const showEmpty = computed(() => props.mailCount === null || props.mailCount === 0)
</script>

<template>
  <!--
    `data-receiving` exposes the same three-state value the guide is derived
    from. It is here for the same reason `data-configured` exists on the masthead:
    the difference between "no channel" and "not known yet" is a real user-facing
    distinction, and a test that cannot see it cannot prove the inbox decides on
    startup rather than only after the domain page was opened.
  -->
  <section
    class="inbox"
    aria-labelledby="inbox-title"
    :data-receiving="receiving === null ? 'unknown' : String(receiving)"
  >
    <header class="head">
      <h2 id="inbox-title">收件箱</h2>
      <button type="button" class="link" @click="emit('configure')">凭据设置</button>
    </header>

    <div
      v-if="guide === 'credentials'"
      class="guide"
      role="status"
      data-testid="guide-credentials"
    >
      <span>还没有配置 API Key，收件不会开始。</span>
      <button type="button" class="action" @click="emit('configure')">去配置</button>
    </div>

    <!-- A key is present, but nothing can receive. Named precisely, with the fix. -->
    <div
      v-else-if="guide === 'receiving'"
      class="guide"
      role="status"
      data-testid="guide-receiving"
    >
      <span>还没有可用的收件通道。需要一个已开启 Receiving 的域名，并加上它要求的 MX 记录。</span>
      <button type="button" class="action" @click="emit('open-domains')">去配置域名</button>
    </div>

    <div v-if="showEmpty" class="empty" data-testid="inbox-empty">
      <p class="empty-title">{{ emptyTitle }}</p>
      <!-- ADR-0001 consequence: this line must be explicit, not left blank. -->
      <p class="empty-note">不展示 Resend 的 Inbox，收件只走 Catch-all。</p>
    </div>

    <!--
      Ticket 09: the list itself. Kept below the guide bars, because those describe
      prerequisites and the list describes mail. `data-testid="inbox-has-mail"` stays on the
      wrapper so the existing acceptance scripts keep observing "mail is present" rather than
      having to know the list's internals.
    -->
    <div v-else class="mail" data-testid="inbox-has-mail">
      <MailList @open="emit('open', $event)" />
    </div>
  </section>
</template>

<style scoped>
.inbox {
  background: #ffffff;
  border: 1px solid #d8dfeb;
  border-radius: 12px;
  padding: 22px 24px;
}

.head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
}

h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.link {
  border: 0;
  background: none;
  padding: 0;
  color: #4c7ce0;
  font-size: 13px;
  cursor: pointer;
}

.guide {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 16px;
  padding: 11px 14px;
  border: 1px solid #f1d9a8;
  border-radius: 9px;
  background: #fff8e8;
  color: #7a5a15;
  font-size: 13px;
}

.action {
  flex: none;
  border: 1px solid #d9c391;
  border-radius: 7px;
  padding: 6px 14px;
  background: #ffffff;
  color: #7a5a15;
  font-size: 13px;
  cursor: pointer;
}

.empty {
  margin-top: 28px;
  padding: 40px 20px;
  border: 1px dashed #d8dfeb;
  border-radius: 10px;
  text-align: center;
}

.empty-title {
  margin: 0;
  font-size: 15px;
  color: #46536a;
}

.empty-note {
  margin: 8px 0 0;
  font-size: 12px;
  color: #7d889c;
}

/* The list brings its own card; this only gives it room below the guide bars. */
.mail {
  margin-top: 18px;
}
</style>
