# 05: Provider、域名、域名页与 smoke

**What to build:** SDK 只出现在 Provider 层；真实 Key 下能列出域名并映射状态；域名页能创建、看 DNS、手动验证；`pnpm smoke` 成为可重复的真实契约检查入口。开启收件能力时页面给得出该加什么记录。

**Blocked by:** 01、03、04

**Status:** done

- [x] `pnpm smoke --only=domain` 对真实 Key 列出域名，数量 > 0
- [x] `can_send` / `can_receive` 由 `capabilities.sending` / `capabilities.receiving` 映射，不用空列表反推
- [x] `domains.dns_snapshot` 保存 Resend 原始 DNS 记录，页面无硬编码值
- [x] 创建域名后立刻出现 DNS 行；验证失败展示 Resend 原文；高风险按钮二次确认
- [x] `capabilities.receiving = 'disabled'` 时显示所需 MX 与「去 Resend 开启」，不得显示成「暂无来信」
- [x] SDK 只在 `src/main/resend/` 内 import（grep 断言）；Fake 与真 SDK 跑同一组契约用例

**Spec:** A-08、A-09、A-10、A-12

## Comments

### 2026-11-08 实现与验收

提交：`f067ce9`。

**结构。** `src/main/resend/provider.ts` 定义四个域名方法（list / create / get / verify）；`sdk-provider.ts` 是唯一构造 `Resend` 的地方；`fake-provider.ts` 是内存实现。`tests/resend/provider-contract.helper.ts` 定义一组契约用例，Fake 与真 SDK 各跑一遍（A-08 要求的「同一组契约用例」）。`domain-errors.ts` 把 SDK 错误映射到 `AppErrorCode`，复用 `api-key-probe` 的 `mapProbeFailure`，只补域名特有的分支。`src/main/core/domain-status.ts` 是纯映射，`src/main/db/domains.repo.ts` 落库，`src/main/core/domains.ts` 是三条通道的业务层，`src/main/ipc/domain.ts` 只做转发。页面在 `src/renderer/pages/Domains.vue`，判断逻辑抽到 `pages/domain-view.ts`，状态在 `stores/domains.ts`。

**为什么把判断抽成纯函数。** 本机没有 DOM 测试库，而页面里「显示哪条引导」「渲染哪些行」正是最容易骗过测试的部分。把规则搬到 `domain-view.ts` 与 `components/inbox-guide.ts` 之后，它们能真正被单测覆盖，组件只剩布局。

### 三个实测发现（都改了设计，不是记录的附注）

原始证据在 `docs/spikes/domain-records.md`，脚本是 `spikes/domain-*.ts`。

1. **收件未开启时，Resend 不下发 Receiving MX。** 建一个 `receiving=disabled` 的域，`create` 与 `get` 都只返回 4 条记录，`record === 'Receiving'` 的条目数为 0。再把收件开起来，MX 出现（`receive.forge.rmta.net`，priority 10）；**再关掉，它又消失**。
   → A-10 那条「显示所需 MX 与去 Resend 开启」无法按原字面实现：主机名不存在，本应用也无权假设一个。页面因此显示「开启后这里会出现需要的 MX 记录」，并明确说明此刻不显示主机名。**这是一处对票面措辞的收窄，理由是「不得假设 MX 配置」与「不得编造 DNS 值」两条硬规则。**

2. **只有建域时就请求 `receiving: enabled`，创建响应里才带 MX。** 实测建域时 `capabilities.receiving = 'enabled'` 的响应立刻有 5 条记录（含 Receiving MX），而 `disabled` 的只有 4 条。
   → `createDomain({ receive: true })` 是默认路径，页面文案也写明「创建时会同时开启发送与收件」。这才让「创建域名后立刻出现 DNS 行」成立。

3. **`domains.list` 不返回 DNS 记录。** `Domain` 类型没有 `records` 字段，只有 `create` / `get` 有。
   → provider 用 `records: null` 表示「这次没带记录」，`[]` 表示「服务端确实没有」。仓储据此决定是否覆盖 `dns_snapshot`：`null` 时保留旧快照。否则每次列表刷新都会清空用户正在复制的 DNS 表。

### 一个真实缺陷（由 smoke 的负向对照发现）

`mapDomainFailure` 最初把所有 `validation_error` 映射成 `INVALID_ARGUMENT`。跑无效 Key 时发现 Resend 对**无效凭据**返回的也是 `name: 'validation_error'`，只是状态码不同：

```text
400  "API key is invalid"                     ← 凭据问题
403  "… domain has been registered already."  ← 域名重名
422  'The domain "…" is invalid.'             ← 域名格式
```

只看 `name` 会把「Key 被撤销」说成「你的域名写错了」。改为：`400` 继续走共享映射（`AUTH_INVALID`，触发凭据横幅），只有 `403/422` 映射成 `INVALID_ARGUMENT`。`tests/resend/domain-errors.test.ts` 有 4 条断言锁住这三个状态码的分组。

### 验收

**门禁全绿**：`pnpm typecheck`、`pnpm test`（29 个文件 / 265 个用例）、`pnpm build`。

**`pnpm smoke`（A-12）三条分支都验过：**

| 场景 | 结果 |
|---|---|
| 有真实 Key，`--only=domain` | `PASS domain 1 个域名；可收件 1 个；状态 verified(verified)`，退码 0 |
| 有真实 Key，全量 | `domain` 与 `sdk` 都 PASS，退码 0 |
| 无 Key | 两项 SKIP，退码 0（干净克隆不该看起来是坏的） |
| 无效 Key | `FAIL domain API key is invalid`，退码 1 |
| `--only=domian` | 未知检查名，退码 2（拼错不能伪装成成功） |

**真实 Electron（`pnpm e2e:domains`，20/20）**，用 `--user-data-dir` 起独立 profile 并通过 CDP 驱动真实渲染进程：

- 未配置 Key：显示凭据引导条，**不**误报「没有收件通道」；域名页给出 Key 相关提示；`domain.list` 返回 `AUTH_INVALID`。
- 真实 Key：`domain.list` 返回 1 个域名，`canSend` / `canReceive` 都是 `true`；域名页渲染出 `ml.mlpoclose.asia`。
- 展开域名时如实显示「本次没有 DNS 记录」，因为列表接口不返回记录。
- 点页面上的「立即验证」按钮（不是直接调 IPC）：4 行 DNS 出现在表格里，状态徽章变为「已验证」，无报错。
- **页面显示的记录值与 IPC 快照逐一相等**——这条断言能抓到页面硬编码或缓存旧值。
- 有可收件域名时收件箱不显示「没有收件通道」；空态仍写明不展示 Resend Inbox。
- 域名页不含 API Key（DOM 与 `window.api` 两处检查）。
- 冷启动（reload）后 `data-receiving` 已是真实布尔值而非 `unknown`，证明启动即读列表。
- `domains` 行已落库，`dns_snapshot` 是 JSON。

**ticket 04 回归**：`pnpm e2e:credentials` 仍 27/27（我改了 `InboxPane` 的 props）。

### 负向对照（确认断言真能失败）

- 把 `inboxGuide` 的 `receiving === false` 分支删掉 → `tests/renderer/inbox-guide.test.ts` 失败 1 例。
- 把启动时的域名加载删掉 → `pnpm e2e:domains` 19/20，`data-receiving=unknown`。
- 把 provider 的 `records` 映射改成恒 `[]` → `tests/resend/sdk-provider.test.ts` 失败 4 例。**这条很重要**：真实账号的域名能收件，E2E 走不到「没有收件通道」分支，所以这个状态只能靠单测覆盖，而它恰恰是 A-10 防的那个「显示成暂无来信」。
- E2E 初稿直接调 `window.api.domain.verify` 而非点按钮，结果页面不更新、用例超时。改成点真实按钮后才通过——这暴露出脚本原本没测「页面」，只测了「通道」。

### 已知偏差与取舍

1. **「显示所需 MX」收窄为「说明 MX 会出现」。** 见上文实测 1。硬规则（§3.3 不得假设 MX 配置、A-10 不得硬编码）优先于票面的字面措辞。**这是本票唯一与票面原文不完全一致的地方。**
2. **删除域名按钮做了二次确认面板，但不执行删除。** `docs/v1-scope.md` §5 没有 `domain.remove` 通道，而 `技术设计案` §3.3 与 §15.6 要求删除需强确认。这两个要求在本票范围里无法同时满足，故：确认面板真实存在（`data-testid="delete-confirm"`，已被 `isDeleteConfirmationRequired` 与 `deleteConfirmationText` 单测覆盖），确认按钮禁用并引导去 Resend 控制台删除。删除通道留给后续票（ticket 11 的级联要求也需要它）。
3. **`region` 与原始 `status` 不落库。** §4 的 `domains` 表没有这两列，给两个显示字符串加一次迁移不值得。它们由仓储在内存里记住（每次 upsert 刷新），重启后为空，页面显示为「无」。这是诚实的缺口，下一次刷新即补齐。
4. **`OpenTracking` / `TrackingCAA` 记录只做展示映射**，不参与任何判断；`recordRowsOf` 对未识别类型原样输出，不隐藏。
5. **A-10 的验收命令写的是 `pnpm exec playwright test tests/e2e/domains.spec.ts`。** 本机没有 Playwright（与 ticket 04 同一已知偏差），用自写 CDP 脚本 `pnpm e2e:domains` 覆盖同等断言，并已验证断言失败时退码非 0。等 D-07 统一引入 Playwright 时迁移。

### 双轴评审与修复

`/code-review` 的两个子 agent 各自独立跑了一遍，多数意见成立，逐条修：

- **收件箱「去配置域名」引导条在正常启动时不会出现（产品缺陷）。** 原实现只在点开域名 tab 时才 `domains.refresh()`，所以普通启动时 `hasReceivingChannel === null`（未知），引导条永远不亮——ticket 04 的偏差 2 并没有真正关闭。改为凭据配置完成后立即加载（`App.vue` 的 `watch` + `immediate`），并把 `data-receiving` 暴露到 DOM 上，让 E2E 能区分「确认没有通道」与「还没读过」。
- **Fake 与真适配器对同一响应的映射不一致。** Fake 只看 `statusCode`，把「域名重名」判成 `AUTH_PERMISSION_DENIED`；生产映射判成 `INVALID_ARGUMENT`。等于页面测试在断言用户永远看不到的文案。现在 Fake 直接调用生产的 `mapDomainFailure`，并新增 `tests/resend/failure-parity.test.ts`：同一个 HTTP 响应同时喂给两个 provider，断言 `code` 相等。
- **`isDeleteConfirmationRequired` 在调用点恒为真**（实参就是字面量 `'delete'`）。删掉那行守卫，谓词只保留给测试与将来的新增动作。
- **`describeStatus` 的第二个参数无人传。** 删掉，「展示 Resend 原文」改为由 `verifyErrorFor(id)` 承担——那是真实的错误路径。
- **`readCapability` 零调用，且 `=== 'enabled'` 在两个 provider 里各写一遍。** 删掉该函数，测试改为通过 provider 断言映射。
- **`auditAction` 在 `credential.ts` 与 `domains.ts` 各一份。** 收归 `core/audit.ts`。
- **`create` 返回后按名字重查**，重复做了一次小写化。改为 `create` 直接返回创建出的 domain。
- **`spikes/domain-capability-shape.ts` 用 `type === 'MX'` 统计收件记录**——正是文档写明错误的判据，会打印出「disabled 时仍有 1 条 MX」的相反结论。改为按 `record === 'Receiving'`，并同时打印两种计数（实测 0 vs 1），让陷阱本身可见。
- **`smoke` 的 SDK 版本写死成字面量。** 改为读 `node_modules/resend/package.json`。
- **英文错误文案混入中文界面。** 改为中文。
- **术语漂移**：引导条原写「可收件的域名」，`CONTEXT.md` 的口径是「收件通道」。已改。
- **`purpose` 列的三/四态缺口**：`purposeOf(false,false)` 返回 `sending`，会存出 `can_send=0` 的自相矛盾行。§4 的 CHECK 只有三个值，加列会破坏 ticket 03 固定的字段清单，故保留该投影，但把限制写成显式契约（`purpose` 是摘要，判断一律读 `can_send`/`can_receive`），并用测试钉住。

**未采纳的两条：**

1. **为 `raw_status` / `region` 加列。** 评审指出重启后「Resend 原文」会丢失。确实如此，但新增列会违反 ticket 03 已验收的「字段名无增删改」（`tests/db/schema.test.ts` 的精确列比对会失败）。我先试了 `0002_domain_detail` 迁移，schema 测试立刻拒绝——这是正确的拒绝。改回内存缓存，并把「不持久」写进注释与本节；A-10 的「展示 Resend 原文」由失败调用的实时 `verifyError` 满足，不依赖该缓存。
2. **`pnpm exec playwright test tests/e2e/domains.spec.ts`。** 与 ticket 04 同一已知偏差：本机没有 Playwright。用 `pnpm e2e:domains` 覆盖同等断言。

**一处自己发现并修的测试弱点：** 冷启动断言最初写成 `bar === !canReceive`。由于 `canReceive` 为真时两边都是 `false`，它在「根本没加载」时也会通过——正是 ticket 03 踩过的「永远通过的断言」。加上 `data-receiving` 后才真正区分：删掉启动加载 → `data-receiving=unknown` → 用例失败（已实测 19/20）。同时也暴露出 E2E 里「真实 Key 保存」会被一次瞬时断网判死，已按 ticket 04 的做法对 `NETWORK_ERROR` 重试。

### 遗留

- `domain.remove` 通道未实现（不在 §5，见偏差 2）。
- 页面不显示「最近一次验证成功时间」之外的时序信息；`last_checked_at` 已有值但仅用于展示。
