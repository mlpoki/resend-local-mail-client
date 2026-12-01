# 12: 草稿、发送、已发送与 unknown

**What to build:** 能存草稿并真的发出去；超时进 `unknown` 且不自动重发；已发送页能分清接受、未知与人工接受。

**Blocked by:** 11、05、01

**Status:** ready-for-agent

- [ ] 草稿落库、幂等键唯一、收件人按 to/cc/bcc 分行；空收件人被拒
- [ ] 真发送成功写 `resend_email_id` + `accepted_at` + `audit_logs`
- [ ] 超时 / 5xx → `unknown` 且不重试；`ECONNREFUSED` 重试 3 次后 `failed`；域名不可发返回 `DOMAIN_NOT_VERIFIED`
- [ ] 已发送页五种状态各自文案；`accepted` 与投递时间分列，无事件时投递显示「未知」
- [ ] 人工接受写 `accepted` + 空 ID + `error_code='MANUAL_ACCEPTED'`，显示「接受（人工确认）」
- [ ] 两个人工出口都需二次确认；重发生成新记录，旧记录保持 `unknown`

**Spec:** C-03、C-04、C-07、C-08、C-09

**UI 落点与边界约定（2026-12-01 策划拍板）：**

- 顶栏一级导航新增「已发送」Tab。
- 本票前端只保功能、信息架构与 `data-testid` 可测性，**不做视觉精修**（统一留待 #14 之后的 UI 重构专项 #14.5）。
- 本票**不**提前改动归属 #14 的 `settings.pickSound` / `settings.soundData` 通道，IPC 契约维持现有 31 条不变。
