# 01: 收件通道跑通 + V-001/V-003 实测

**What to build:** 让真实收件跑通，并把 Provider 的收件侧签名定下来。人工前置：给收件子域加 Resend 要求的 MX、提供一个可用 Key。跑通后投两封自建邮件——一封带 `In-Reply-To` / `References`，一封带附件——取列表与详情，填完 `headers` 三件套的判定表。

**Blocked by:** None (需要人工先补 MX 与 Key)

**Status:** done

- [x] 收件子域 MX 已添加，`capabilities.receiving = 'enabled'`，域名验证通过
      → MX `ml → receive-apne1.forge.rmta.net (prio 10)` 于 14:06Z 加入并在 authoritative NS 可见；`domains.verify` 复核后所有记录 `verified`，域名回到 `verified`。
- [x] `KEY_FILE` 可用，`receiving.list` 返回非空列表
- [x] 两封样本已投递并取到：一封带回复头，一封带附件
      → 样本由 `spikes/deliver-samples.ts` 自投（附件 + 内嵌图 1 封、plain 1 封、回复头 1 封），最终 6 封入站样本。
- [x] `list` / `get` 的真实字段形状脱敏记录（不含正文、Key、真实地址）
      → `docs/spikes/V-001.md` §2；原始报告 `.spike-out/v001-receiving.json`（gitignore）。
- [x] `headers` 判定表填完：`Message-ID` / `In-Reply-To` / `References` 可得 / 部分可得 / 不可得
      → **三件套全部可得**，`VERDICT: available`，B-04/C-05 走方案 A。见 `docs/spikes/V-003.md`。
- [x] Provider 收件签名定稿：`list` / `get` / `attachments` 三方法，两套附件类型不混用
      → `docs/spikes/V-001.md` §4–§5（`InboundAttachmentRef` 与 `DownloadableAttachment` 分离）。
- [x] 结论写入 `docs/spikes`，顶部标 SDK 版本与实测日期

**高危：** `headers` 三件套的判定决定 07（会话归并）与 13（回复头）的分支，不得按默认假设推进。

**Spec:** A-08（收件部分）、S-01、S-02

## Comments

### 2026-11-06 · 实测进展（agent）

**Key 已接入**：`.env.local`（gitignore），`RESEND_API_KEY` 可用。`resend@6.37.0` 精确锁定，
node v24.14.0。脚本：`spikes/check-domains.ts`、`spikes/enable-receiving.ts`、
`spikes/v001-receiving.ts`、`spikes/v003-headers.ts`；判定逻辑 `spikes/lib.ts` + `tests/spikes/lib.test.ts`（18 例全绿）。

**Resend 侧状态**：域 `ml.mlpoclose.asia`（`6b8e7574-…`，ap-northeast-1）原本 `verified / sending=enabled / receiving=disabled`。
已调用 `domains.update({ capabilities: { receiving: 'enabled' } })`，状态转为 `partially_verified`，
必需记录里随即出现唯一一条 Receiving MX：

```text
type=MX  name=ml  priority=10  value=receive-apne1.forge.rmta.net  ttl=Auto
status=pending
```

等价的 zone-file 写法：`ml.mlpoclose.asia. 1800 IN MX 10 receive-apne1.forge.rmta.net.`

**已拿到 1 封真实来信**（13:16Z 到达，早于上面这次 capability 切换；Gmail 发出，`authentication` 三项全 pass）。
`list` 形状：`object='list' has_more=false data=1`；列表项**不含** `object/received_for/headers/html/text/raw`，
但**含** `message_id`；详情额外给出类型定义里没有的 `authentication`（spf/dkim/dmarc）与 `html_format`
（默认 `data_uri`）。`headers` 19 项、**键名全小写**、值全为字符串，`message_id` 与 `headers['message-id']` 归一化后相等。

**异常（已记入 V-001 §6）**：`receiving=disabled` 期间列表里已有来信，而公共 DNS 两次查不到该域 MX。
即「收件能力未开启」≠「列表为空」，A-10/A-11 的文案要求由此得到更强证据。最可能来源是 Resend 面板测试投递。

**待人工**：① 在 Cloudflare 区域 `mlpoclose.asia` 加 §上 的 MX，然后我跑 `domains.verify`；
② 投两封样本——一封**回复形态**（要有 `In-Reply-To`/`References`）、一封**带附件**；顺带凑到 >2 封以实测 `after` 游标。

**未完成**：附件端点实测、`after` 游标语义、`html_format` 正样本、`In-Reply-To`/`References` 判定。

### 2026-11-06 · 收尾（agent）

**MX 已生效**：`ml.mlpoclose.asia` 的 authoritative NS 立即解析到 `MX 10 receive-apne1.forge.rmta.net`
（zone serial `2419424460 → 2419460085`）。`spikes/verify-domain.ts` 调 `domains.verify` 后：
第一次仍 `pending`，约一分钟后四条记录全 `verified`，域名 `status=verified`。
→ **DNS 生效 ≠ Resend 立刻 verified**，验证脚本必须允许重试（已固化进脚本）。

**样本**：`spikes/deliver-samples.ts` 用发送 API 自投 3 封（附件+内嵌图、plain、回复头），最终入站 6 封。

**V-001 全部测到**：
- 分页 `limit=2 → data=2 has_more=true`；`after=<末条 id> → 下一页不含该 id` → **`after` 是排他游标**。
- 附件 2 条：`image/png` `disposition=inline` `content_id=sample-inline-image` / `text/plain` `disposition=attachment`；
  详情内嵌与端点返回的 **id 集合逐一相等**；端点有 `download_url` + `expires_at`，内嵌没有。
- `html_format`：默认 `data_uri` → 0 个 `cid:` 引用；显式 `'cid'` → 1 个 `cid:`、0 个 `data:`。

**V-003 结论（高危项落地）**：`Message-ID` / `In-Reply-To` / `References` **全部可得**，`VERDICT: available`。
键名全小写、值全为字符串，顶层 `message_id` 与 `headers['message-id']` 逐封相等，列表项即含 `message_id`。

**意外发现（影响 C-05）**：SDK `headers` 注释写着 `In-Reply-To`/`References`/`Reply-To`「由 Resend 设置、发送会 422」，
但 `resend@6.37.0` 实测**接受**这些自定义头，且入站读回的值与写入值**逐字符相等**。
即回复头可以写在 `emails.send` 的 `headers` 里 → C-05 不必退化。
但这是未文档化行为，C-05 必须保留退化分支，A-12 smoke 要加「写入被接受且入站可读回」一项，变 422 即 FAIL。

**票面关闭**：六项验收全绿，`Status: done`。后续票（05/06/07/08/12/13）不再有 `pending_verification` 的理由。

### 2026-11-06 · 复核（agent 自查，双轴）

`/code-review` 的 `git diff <fixed-point>...HEAD` 基线不存在（本仓库不是 git 仓库），两个复核子 agent 又都异常退出，
故这两个轴由我按同样的口径手工过了一遍，**仅覆盖本次新增文件**，不冒充完整评审。

**Standards 轴**
- 硬违规：无。仓库只有 `AGENTS.md` + `docs/agents/*`，没有编码规范文件，故无文档级规则可违反。
- 重复代码（已修）：`check-domains.ts` 与 `enable-receiving.ts` 各自复制了一份 `.env.local` 解析器，
  已删掉，统一走 `spikes/lib.ts` 的 `requireApiKey()`。改后 `tsc` 与两个脚本复跑均正常。
- 判断项（保留）：`spikes/lib.ts` 里 `applyEnvFile` 有副作用、其余为纯函数，同文件混两种角色；
  体量小、且单测只覆盖纯函数，暂不拆。

**Spec 轴**
- S-01 验收：`pnpm spike:v001` 对真实 Key 跑通 list → get → attachments，输出只含字段名与类型；
  `V-001.md` 记录了 SDK 版本、三个方法签名、分页字段名、`has_more`/`after` 实测、单条可得性表。**满足**。
- S-02 验收：自建带 `In-Reply-To` 的样本、打印 headers 键名（值脱敏）、写明可得性 / 键名大小写形态 /
  值是字符串 / 退化规则。**满足**。
- 收件签名与两套附件类型：见 `V-001.md` §4–§5，`InboundAttachmentRef` 与 `DownloadableAttachment` 分离。**满足**。
- §0：未引入批次 / 部分失败 / 抑制名单 / 退订 / 工具权限 / MCP；术语沿用 `CONTEXT.md`（收件通道 / 收件地址 / Catch-all / 接受 / 投递 / 未知）。
- **发现并已修一处「文档说了没测到的事」**：`V-001.md` §2 原写 `from` 「形如 `显示名 <地址>`」，
  实测 6 封样本的 `from` **全是裸地址、无显示名**，已改为「不得假设一定有显示名」。
- 越界（判断项）：`check-domains.ts` / `enable-receiving.ts` / `verify-domain.ts` / `deliver-samples.ts`
  四个辅助脚本不在 S-01/S-02 的文件清单里，但都是本票验收（MX + 验证 + 投样）必需，保留。
