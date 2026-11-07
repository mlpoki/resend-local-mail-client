# 05: Provider、域名、域名页与 smoke

**What to build:** SDK 只出现在 Provider 层；真实 Key 下能列出域名并映射状态；域名页能创建、看 DNS、手动验证；`pnpm smoke` 成为可重复的真实契约检查入口。开启收件能力时页面给得出该加什么记录。

**Blocked by:** 01、03、04

**Status:** ready-for-agent

- [ ] `pnpm smoke --only=domain` 对真实 Key 列出域名，数量 > 0
- [ ] `can_send` / `can_receive` 由 `capabilities.sending` / `capabilities.receiving` 映射，不用空列表反推
- [ ] `domains.dns_snapshot` 保存 Resend 原始 DNS 记录，页面无硬编码值
- [ ] 创建域名后立刻出现 DNS 行；验证失败展示 Resend 原文；高风险按钮二次确认
- [ ] `capabilities.receiving = 'disabled'` 时显示所需 MX 与「去 Resend 开启」，不得显示成「暂无来信」
- [ ] SDK 只在 `src/main/resend/` 内 import（grep 断言）；Fake 与真 SDK 跑同一组契约用例

**Spec:** A-08、A-09、A-10、A-12
