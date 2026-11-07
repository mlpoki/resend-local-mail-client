# 域名记录形状实测（A-09 前置）

- SDK：`resend@6.37.0`（`package.json` 精确锁定）
- 实测日期：2026-11-07
- 脚本：`spikes/domain-capability-shape.ts`、`spikes/domain-receiving-create.ts`、`spikes/check-domains.ts`
- 结论：两条，都影响 A-10 的文案与 A-09 的落库策略

## 1. `receiving` 未开启时，Resend 不返回 Receiving MX

建一个 `capabilities.receiving = 'disabled'` 的域（`probe-88ea87c8.mlpoclose.asia`），`domains.create` 与 `domains.get`
都只返回 4 条记录：

```text
DKIM  TXT    resend._domainkey.probe-88ea87c8
SPF   MX     send.probe-88ea87c8      value=feedback-smtp.us-east-1.amazonses.com
SPF   TXT    send.probe-88ea87c8
SPF   CNAME  rsend.probe-88ea87c8
```

`record === 'Receiving'` 的条目数 = 0。注意第一条 SPF 记录**也是 MX 类型**，所以「按 type=MX 找收件记录」是错的，
必须按 `record === 'Receiving'` 判定。

**对 A-10 的后果**：`capabilities.receiving = 'disabled'` 时无法展示具体的 MX host（Resend 还没生成），
页面只能说明「开启 Receiving 后记录才会出现」，并把开关注明在 Resend 侧。**不得**编一个 MX 值出来，
也不得把空列表说成「暂无来信」。记录一旦存在（含 Receiving），页面按快照原样渲染。

## 2. 建域时直接要 Receiving，MX 立刻出现在创建响应里

建一个 `capabilities = { sending: 'enabled', receiving: 'enabled' }` 的域（`probe-rx-d3472476.mlpoclose.asia`），
`domains.create` 的响应**已经带** 5 条记录，其中：

```text
Receiving  MX  status=not_started  priority=10  name=probe-rx-d3472476  value=receive.forge.rmta.net
```

`domains.get` 返回同一份。即「创建后立刻出现 DNS 行」这条验收，前提是创建时就请求 `receiving: enabled`。

**对 A-09 的后果**：`createDomain` 固定请求 `sending` + `receiving` 双开启（本应用靠 Catch-all 收信），
并在建域按钮旁把这点写明。这样新建的域马上就有完整 DNS 清单；只有历史上建域时没开收件的域才会落到
上面第 1 条的文案。

## 3. `domains.list` 不返回 DNS 记录

`Domain` 类型没有 `records` 字段（只有 `domains.create` / `domains.get` 返回 `DomainRecords[]`）。
所以「列表刷新」不能覆盖 `dns_snapshot`：provider 用 `records: null` 表示「这次没取记录」，
`[]` 才表示「服务端确实没有记录」。落库据此决定是否覆盖快照。

## 附：清单与状态原始值

`domains.list` 一个域时的原始字段（值脱敏）：

```text
id, name, status, created_at, region, capabilities{sending,receiving}, open_tracking?, click_tracking?, tracking_subdomain?
```

域名 `status` 实测出现过：`not_started`、`pending`、`partially_verified`、`verified`、`failed`、`partially_failed`。
记录 `status` 实测出现过：`not_started`、`pending`、`verified`、`failed`、`temporary_failure`。
两类都保留原始字符串，内部枚举另行映射（见 `src/main/core/domains.ts`）。
