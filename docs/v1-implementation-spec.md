# V1 实现规格（任务级）

> 状态：待实现；含 3 个前置 spike，未闭环前不得视为完工。
> 输入与权威顺序：`docs/v1-scope.md` > `docs/adr/0001-0004` > `CONTEXT.md` > `Resend Local Mail Client 技术设计案.md`。
> 本文件只做一件事：把已定稿的范围拆成可独立提交、可独立验收的任务。架构、选型、目录树、DDL 正文一律不复述，按节号引用。

## 0. 读法与硬规则

- **任务编号**：`S-` spike，`A/B/C/D-` 对应 `v1-scope.md` §11 的阶段。一个任务 = 一次提交，改动 ≤ 约 300 行；超出即拆（如 A-05/A-06 就是拆开的结果）。
- **验收命令的前置假设**：`pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm dev`、`pnpm smoke` 由 A-01 / A-12 建立；`test` 默认跑 Vitest，e2e 用 Playwright。命令里的 `<...>` 表示由测试夹具或真实配置填入的值。
- **`pending_verification` 的用法**：凡行为依赖 V-001 / V-002 / V-003 / V-004 / V-007 / V-008，任务状态只能写 `pending_verification`，不得写「已实现」「已验证」。这些任务**可以**写代码，但**不得**在 spike 结论落地前关闭。
- **「阻塞」与「待验证」的分工**：「阻塞」= 无法开始实现（依赖未验证的接口形状，如 V-001 / V-003）；「待验证」= 可以开始、也可以交付代码，但结论未落地前不得关闭（如 V-002 / V-004 / V-007 / V-008）。只影响文案、默认值或未来行为的项，**不得**写成阻塞。
- **不得回填的概念**：批次、部分失败、抑制名单、退订、工具权限等级、MCP。看到任何任务暗示这些，直接判为规格错误。
- **术语**：严格用 `CONTEXT.md`。收件一律说「收件通道 / 收件地址 / Catch-all」，发送结果只说「接受 / 投递 / 未知」。

---

## 1. Spike（阶段 A 之前，产出实测结论，不产出功能代码）

执行顺序固定为 S-01 → S-02 → S-03。S-02 与 S-03 复用 S-01 建立的脚本与 API 形状，不得先跑。

### S-01 · Receiving API 形状实测（V-001，附带 V-002）
- **目标**：用锁定版 SDK 实测 `list / get / attachments` 的真实方法名、入参、返回形状，并记录列表排序与游标语义。
- **依赖**：—
- **文件**：`spikes/v001-receiving.ts`、`docs/spikes/V-001.md`、`.env.local`（不提交）
- **验收**：`pnpm tsx spikes/v001-receiving.ts` 对真实 Key 跑通 list → get → attachments，打印脱敏 JSON 形状（字段名 + 类型，不含正文、不含 Key）；`docs/spikes/V-001.md` 写入 SDK 版本、三个方法签名、分页字段名、`has_more`/`after` 的实测行为、单条字段可得性表。
- **阻塞**：产出即 V-001 / V-002 结论。结论落地前，B-01、B-02、B-05、B-06 一律 `pending_verification`（B-13 的起点提示按保守措辞处理，不算阻塞）。

### S-02 · `headers` 中 `Message-ID` 可得性（V-003，**高风险**）
- **目标**：实测收件详情的 `headers` 能否取到 `Message-ID` / `In-Reply-To` / `References`，并给出会话归并的方案 A / 方案 B。
- **依赖**：S-01
- **文件**：`spikes/v003-headers.ts`、`docs/spikes/V-003.md`
- **验收**：向 Catch-all 地址发一封自建带 `In-Reply-To` 的信，脚本打印 `Object.keys(headers)`（值脱敏）；文档必须写明：是否可得、键名的大小写形态、值是数组还是字符串、缺失时的退化规则（`thread_id = resend_email_id`；回复不写 `In-Reply-To` / `References`）。
- **阻塞**：产出即 V-003 结论。结论为「不可得」时，B-04 与 C-05 走退化分支，C-05 的验收改为「回复为独立邮件 + 界面明确提示线程关系不确定」。

### S-03 · Inbox 与 Catch-all 路由关系（V-004）
- **目标**：实测同一域下注册 Inbox 后，同域未注册地址的来信是否仍被 Catch-all 轮询到，复核 ADR-0001 的前提。
- **依赖**：S-01
- **文件**：`spikes/v004-routing.md`（手工实验记录，不改代码）
- **验收**：为该域注册 1 个 Inbox；分别向 Inbox 地址、同域未注册地址各发一封；用 `receiving.list` 轮询并记录两封是否可见、以何种 ID 出现；结论与实验日期写入文档。
- **阻塞**：产出即 V-004 结论。若 Inbox 地址的来信不再出现，ADR-0001 的「信凭空消失」风险成立，A-11 的空态文案必须写死「不展示 Resend 的 Inbox」，而非留白。

---

## 2. 阶段 A — 骨架、IPC、迁移、凭据、域名页

### A-01 · 工程骨架可启动
- **目标**：electron-vite + Vue 3 + TypeScript 单包可启动，并建立 `typecheck` / `test` / `build` / `dev` 四个基线脚本。
- **依赖**：—
- **文件**：`package.json`、`pnpm-lock.yaml`、`electron.vite.config.ts`、`tsconfig*.json`、`src/main/index.ts`、`src/preload/index.ts`、`src/renderer/{index.html,main.ts,App.vue}`
- **验收**：`pnpm install && pnpm typecheck && pnpm build` 全绿；`pnpm dev` 出现窗口并渲染占位页；`package.json` 的 `engines.node` 写明 ≥ 22 且与实际 `node -v` 相符；依赖版本写入锁文件而非手写。
- **阻塞**：—

### A-02 · Electron 安全基线
- **目标**：主窗口按 `v1-scope.md` §3 配置，渲染进程无 Node 能力，主界面有 CSP。
- **依赖**：A-01
- **文件**：`src/main/window.ts`、`src/main/index.ts`、`src/renderer/index.html`、`tests/main/window.test.ts`
- **验收**：`pnpm vitest run tests/main/window.test.ts` 断言 `contextIsolation===true`、`nodeIntegration===false`、`sandbox===true`；DevTools 中 `typeof require`、`typeof process` 均为 `undefined`；DevTools Console 无 CSP 违规告警。
- **阻塞**：—

### A-03 · IPC 契约层与错误码
- **目标**：把 §5 的通道表落成共享类型 + Zod schema + 主进程注册器 + preload 白名单，并定义 `AppErrorCode`。
- **依赖**：A-02
- **文件**：`src/shared/ipc.ts`、`src/shared/schemas/*.ts`、`src/shared/errors.ts`、`src/preload/index.ts`、`src/main/ipc/registry.ts`、`tests/ipc/contract.test.ts`
- **验收**：`pnpm vitest run tests/ipc/contract.test.ts` 断言 `preload` 暴露的方法名集合**恒等于** §5 表（33 条，其中 `settings.pickSound` / `settings.soundData` 归属 #14，#12–#13 期间契约保持 31 条；多一个、少一个都失败）；调用表外通道抛错且 handler 未被调用；非法入参返回 `Err{code:'INVALID_ARGUMENT'}` 且 handler 未被调用；`grep -rn "ipcRenderer" src/renderer` 为空。
- **阻塞**：—

### A-04 · 日志与脱敏
- **目标**：主进程统一日志（时间、模块、操作、requestId、错误摘要），对 Key 与认证头做强制脱敏。
- **依赖**：A-01
- **文件**：`src/main/log.ts`、`src/main/index.ts`、`tests/main/log.test.ts`
- **验收**：`pnpm vitest run tests/main/log.test.ts` 注入 `re_` 前缀假 Key 与 `Authorization` 头，对落盘文件 `grep` 命中数为 0；每行含 requestId；`userData/logs/application.log` 可读且按日期切分。
- **阻塞**：—

### A-05 · SQLite 连接与迁移框架
- **目标**：better-sqlite3 连接（WAL + `foreign_keys=ON`）+ 版本化迁移执行器 + `schema_meta`，并前置校验 FTS5 可用。
- **依赖**：A-04
- **文件**：`src/main/db/index.ts`、`src/main/db/migrate.ts`、`src/main/db/migrations/0000_meta.ts`、`tests/db/migrate.test.ts`
- **验收**：干净临时目录连续执行两次迁移均成功且 `schema_meta` 无重复行；`PRAGMA journal_mode` 返回 `wal`；`PRAGMA foreign_keys` 返回 1；`sqlite_version()` < 3.34 时抛出明确错误；`pnpm vitest run tests/db/migrate.test.ts` 绿。
- **阻塞**：—

### A-06 · 基线 DDL 迁移
- **目标**：把 §4 的 DDL 原样落成 0001 迁移，含全部索引、FTS5 虚表与 AI/AD/AU 触发器。
- **依赖**：A-05
- **文件**：`src/main/db/migrations/0001_baseline.ts`、`tests/db/schema.test.ts`
- **验收**：`pnpm vitest run tests/db/schema.test.ts` 对比 `sqlite_master` 的表/索引/触发器名单；插入一行 `received_emails` 后 `email_fts` 可命中，UPDATE 后命中新词、DELETE 后不再命中；字段名与 §4 逐一比对，**无增删改名**。
- **阻塞**：—

### A-07 · 凭据存储与 `credential.*`
- **目标**：用 `safeStorage` 在主进程保存/读取/清除 API Key，并实现三个凭据通道。
- **依赖**：A-03、A-04
- **文件**：`src/main/credentials.ts`、`src/main/ipc/credential.ts`、`tests/main/credentials.test.ts`
- **验收**：`credential.set` 后 `credential.status` 返回 `{configured:true}`；重启应用后仍为 true；`strings userData/database/mail.db | grep <key>` 为空；日志 `grep` 为空；`credential.clear` 后为 false；DevTools 中序列化 `window` 后检索不到 Key。
- **阻塞**：—（safeStorage 在 Windows 的跨重启/跨用户行为见未决项 4，不列为阻塞）

### A-08 · Provider 接口与 SDK 适配层
- **目标**：定义 `ResendProvider` 本地接口，SDK 只出现在 `src/main/resend/`，并实现连接与域名四方法。
- **依赖**：A-07
- **文件**：`src/main/resend/provider.ts`、`src/main/resend/sdk-provider.ts`、`src/main/resend/fake-provider.ts`、`tests/resend/contract.test.ts`
- **验收**：`pnpm vitest run tests/resend/contract.test.ts` 用同一组契约用例跑 Fake 与 SDK 适配（无 Key 时 SDK 侧 skip）；`grep -rn "from 'resend'" src | grep -v "^src/main/resend/"` 为空；FakeProvider 可注入超时、429、重复返回。
- **阻塞**：—（Receiving 方法按 S-01 结论在 B-02 补，本任务不做）

### A-09 · 域名仓储与 `domain.*`
- **目标**：实现域名列表/创建/手动验证三条通道，落库并映射为内部 `DomainStatus`。
- **依赖**：A-06、A-08
- **文件**：`src/main/core/domains.ts`、`src/main/db/domains.repo.ts`、`src/main/ipc/domain.ts`、`tests/core/domains.test.ts`
- **验收**：`pnpm vitest run tests/core/domains.test.ts` 覆盖 6 种状态映射与未知值兜底；`can_send` / `can_receive` 由 `capabilities.sending` / `capabilities.receiving` 映射（V-001 实测确认该字段可读），**不得用收件列表是否为空反推**；`pnpm smoke --only=domain` 对真实 Key 列出域名并打印数量（>0 才算通）；创建后 `domains.dns_snapshot` 保存 Resend 原始记录。
- **阻塞**：—

### A-10 · 域名页
- **目标**：域名列表、创建、DNS 记录展示、手动验证、失败原因与二次确认。
- **依赖**：A-09
- **文件**：`src/renderer/pages/Domains.vue`、`src/renderer/stores/domains.ts`、`tests/e2e/domains.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/domains.spec.ts`（FakeProvider）覆盖空态、创建后出现 DNS 行、验证失败展示 Resend 原文、高风险按钮需二次确认；`capabilities.receiving='disabled'` 时显示明确文案与所需 MX 记录，不得把空列表当作「暂无来信」；页面源码无硬编码 DNS 值（记录类型常量只用于渲染分支）。
- **阻塞**：—

### A-11 · 首次启动与凭据空态
- **目标**：无凭据时引导输入 Key 并测试连接，按错误码提示，成功后进入主界面；运行期 Key 失效显示横幅。数据目录固定为 `app.getPath('userData')`，不提供选择。
- **依赖**：A-07、A-03
- **文件**：`src/renderer/pages/Onboarding.vue`、`src/renderer/App.vue`、`tests/e2e/onboarding.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/onboarding.spec.ts` 覆盖空 Key 内联错误、`AUTH_INVALID` 提示、成功进入主界面、重启后不再出现引导；无可用收件通道时收件箱顶部有「去配置域名」引导条；收件箱空态含一行明确文案「不展示 Resend 的 Inbox，收件只走 Catch-all」（ADR-0001 的后果要求，不能留白）。
- **阻塞**：—（数据目录固定 `userData`，见已拍板 D2）

### A-12 · `pnpm smoke` 脚手架
- **目标**：真实凭据下的手工契约检查入口，逐项打印 PASS/FAIL/SKIP 与 SDK 版本。
- **依赖**：A-09、S-01
- **文件**：`scripts/smoke.ts`、`package.json`（`smoke` 脚本）
- **验收**：无 Key 时全项 SKIP 且退码 0；有 Key 时 domain 项 PASS；Receiving 项按 S-01 结论显示 PASS 或 `pending_verification`；任何真实失败退码非 0；输出不含 Key 与正文。
- **阻塞**：Receiving 部分 pending **V-001**

### A-13 · 单实例与启动行为
- **目标**：第二个实例唤醒已有窗口后自行退出。
- **依赖**：A-02
- **文件**：`src/main/single-instance.ts`、`src/main/index.ts`、`tests/main/single-instance.test.ts`
- **验收**：PowerShell `Start-Process` 间隔 2s 连开两次，`(Get-Process ResendLocalMail).Count -eq 1` 且第一次的窗口被聚焦；`pnpm vitest run tests/main/single-instance.test.ts` 覆盖 `requestSingleInstanceLock()` 返回 false 时走 show/quit 分支。
- **阻塞**：—

### A-14 · 设置读写与默认值
- **目标**：实现 `settings.get` / `settings.set` / `settings.pickSound` / `settings.soundData`，落 `settings` 表，并给出全部字段的默认值与范围 clamp；音效路径由主进程独占。
- **依赖**：A-03、A-06
- **文件**：`src/main/settings.ts`、`src/main/ipc/settings.ts`、`src/shared/settings.ts`、`tests/main/settings.test.ts`
- **验收**：`pnpm vitest run tests/main/settings.test.ts` 覆盖无记录时返回默认值（含随 #14 将 `pollBackgroundSeconds` 默认值由 `300` 调整为 `60`）、越界值被 clamp（`pollVisibleSeconds=1 → 10`、`pollBackgroundSeconds=-1 → 0`）、`patch` 只改传入字段、字段类型错误返回 `INVALID_ARGUMENT` 且不落库、重启后仍生效；`settings.set` 传 `notifySoundPath` 被拒；`pickSound` 取消返回 `null`，成功仅返回 `{ filename }` 而不暴露绝对路径给渲染进程；`soundData` 返回 `data:` URI 且不暴露绝对路径给渲染进程。
- **阻塞**：—

### 阶段 A 出口检查（对应 §9「工程」+ §11 阶段 A 出口）

| §9 验收项 | 由谁满足 | 复核方式 |
|---|---|---|
| 冷启动 < 3s | A-01、A-02 | `Measure-Command { pnpm start }`，记录未打包基线；打包后由 D-07 复测 |
| `schema_meta` 迁移幂等 | A-05、A-06 | `tests/db/migrate.test.ts` 连跑两次 |
| Renderer / DevTools 检索不到 Key | A-02、A-07、A-11 | DevTools 手工检索 + `credentials.test.ts` |
| 日志全文检索不到 Key | A-04 | `grep` 日志文件命中数 0 |
| 第二个实例只唤起已有窗口 | A-13 | 双开进程计数 |
| 能列出真实域名 | A-09、A-12 | `pnpm smoke --only=domain` |

---

## 3. 阶段 B — 收件同步、正文、内嵌图片、附件、列表/详情/搜索/筛选、沙箱渲染

### B-01 · 水位扫描与分页循环（纯函数）
- **目标**：实现「连续命中 3 个已知 ID 即停」的扫描计划器，输入页结果、输出是否继续，不触网、不读时钟。
- **依赖**：A-08、S-01
- **文件**：`src/main/core/sync/watermark.ts`、`tests/core/watermark.test.ts`
- **验收**：`pnpm vitest run tests/core/watermark.test.ts` 覆盖 0 命中、1/2/3 连续命中、中间插入未知项后计数归零、`has_more=false` 终止、`full=true` 忽略 streak；函数签名接受注入的时间源，源码中无 `Date.now()`。
- **阻塞**：**V-001**（分页形状）。V-002 只决定「从哪一页开始」的起点提示，按 §0 的分工不算阻塞——ADR-0003 本来就不把起始页当正确性依据。

### B-02 · 同步执行器与落库
- **目标**：串起 list → 详情 → 事务写入（邮件 + 收件人 + 附件元数据）→ 写 `sync_state`，单条失败隔离，单页失败按 1s/4s/16s 退避。
- **依赖**：A-06、B-01、S-01、S-02
- **文件**：`src/main/core/sync/runner.ts`、`src/main/db/mail.repo.ts`、`src/main/resend/sdk-provider.ts`（Receiving 方法）、`tests/core/sync-runner.test.ts`
- **验收**：`pnpm vitest run tests/core/sync-runner.test.ts`（FakeProvider）覆盖 3 封新信全入库；第 2 封 `get` 抛错时该条 `sync_status='failed'` 其余成功；单页 429 三次后本轮标 `sync_state='failed'`；重复返回同一 ID 只产生一行；写入失败时事务回滚且 `sync_state` 不推进。
- **阻塞**：**V-001**、**V-003**。V-002 只影响起点提示，按 §0 的分工不算阻塞。

### B-03 · 正文与 `search_text` 归一化
- **目标**：入库时计算 `search_text`（优先 `text`，否则 HTML 去标签）、收件地址小写写入、`kind` 分类。
- **依赖**：B-02
- **文件**：`src/main/core/mime.ts`、`tests/core/mime.test.ts`
- **验收**：`pnpm vitest run tests/core/mime.test.ts` 覆盖仅 text、仅 html（含 `<style>` 与 `<script>` 片段）、二者皆有、皆无、To/Cc/Bcc 混合大小写、非 ASCII 主题；断言 `search_text` 不含 `<` `>` 标签片段，`email_recipients.address` 全小写。
- **阻塞**：**V-001**（字段可得性）

### B-04 · 会话归并
- **目标**：按 §6.1 规则确定 `thread_id`，并落实 S-02 的分支选择。
- **依赖**：B-02、S-02
- **文件**：`src/main/core/threading.ts`、`tests/core/threading.test.ts`
- **验收**：`pnpm vitest run tests/core/threading.test.ts` 覆盖 References 逆序命中、References 未命中而 `in_reply_to` 命中、二者全空回落 `message_id`、`message_id` 也为空回落 `resend_email_id`、迟到回复不回溯（原信后入库时旧行 `thread_id` 不变）。
- **阻塞**：**V-003（高风险）**。结论为「不可得」时，入参改为 `in_reply_to` 字符串匹配，`thread_id` 规则同步退化。

### B-05 · 内嵌图片转存
- **目标**：`cid:` 图片下载后以 `data:` URI 内联，单图 > 5MB 跳过并留标记；远程图片不动。
- **依赖**：B-02、S-01
- **文件**：`src/main/core/sync/inline-images.ts`、`tests/core/inline-images.test.ts`
- **验收**：`pnpm vitest run tests/core/inline-images.test.ts` 覆盖单图成功替换、超限跳过、下载失败不阻塞入库（`sync_status` 仍 `complete`，保留原始 `cid:` 引用）、`http(s)` 引用不被改写。
- **阻塞**：**V-001**（附件取回方式）

### B-06 · 附件按需下载
- **目标**：实现 `attachment.download` / `attachment.reveal`，含文件名清理、根目录内校验、失败重试 3 次、`pending/done/failed/skipped` 状态机。
- **依赖**：B-02、A-03
- **文件**：`src/main/core/attachments.ts`、`src/main/ipc/attachment.ts`、`tests/core/attachments.test.ts`
- **验收**：`pnpm vitest run tests/core/attachments.test.ts` 覆盖 `../../evil.exe`、`CON`、超长名、同名冲突、目标越界抛错且不落盘、签名 URL 过期后重取一次再失败；成功文件落在 `userData/attachments/<emailId>/` 内；`reveal` 只调用 `shell.showItemInFolder`，不执行文件。
- **阻塞**：**V-001**（附件取回方式）。V-008 只影响「未保存，过期后不可获取」的文案，不阻塞实现

### B-07 · 列表查询与分页
- **目标**：实现 `mail.list` 的 folder / address / query 组合与 `nextCursor`，默认过滤 `deleted_at IS NULL`。
- **依赖**：A-06、B-02
- **文件**：`src/main/db/mail.query.ts`、`src/main/ipc/mail-list.ts`、`tests/db/mail-query.test.ts`
- **验收**：`pnpm vitest run tests/db/mail-query.test.ts` 覆盖三种过滤条件任意组合、`folder` 只接受 `inbox | archived | starred | trash` 且其他值返回 `INVALID_ARGUMENT`、`limit` 边界（1 / 100 / 越界）、游标翻页不重不漏、已删除行不出现；`EXPLAIN QUERY PLAN` 断言 `idx_received_at` 与 `idx_recipients_address` 被使用。
- **阻塞**：—

### B-08 · 搜索
- **目标**：≥3 字符走 FTS5 trigram，<3 字符走 `LIKE`，1 万封下 < 200ms。
- **依赖**：B-07
- **文件**：`src/main/db/search.ts`、`tests/db/search.test.ts`、`scripts/bench-search.ts`
- **验收**：`pnpm vitest run tests/db/search.test.ts` 覆盖「发票」（2 字）命中与 3 字以上命中；`pnpm tsx scripts/bench-search.ts` 生成 1 万封 fixture 并输出 p50/p95，断言 p95 < 200ms；命中摘要中不出现 HTML 标签。
- **阻塞**：—

### B-09 · 收件地址聚合与筛选
- **目标**：实现 `address.list` 与按地址筛选的列表入口。
- **依赖**：B-07
- **文件**：`src/main/db/addresses.repo.ts`、`src/main/ipc/address.ts`、`tests/db/addresses.test.ts`
- **验收**：`pnpm vitest run tests/db/addresses.test.ts` 覆盖同一地址大小写不同计为一组、`count` 与 `lastReceivedAt` 正确、已删除邮件不计入；`address.list` 按 `lastReceivedAt` 倒序。
- **阻塞**：—

### B-10 · 沙箱正文渲染组件
- **目标**：DOMPurify + `sandbox="allow-scripts"`（无 `allow-same-origin`）+ 固定 CSP + 高度回传校验 + 链接拦截。
- **依赖**：A-02
- **文件**：`src/renderer/components/MailBodyFrame.vue`、`src/renderer/lib/sanitize.ts`、`tests/renderer/mail-body.test.ts`、`tests/e2e/mail-body.spec.ts`
- **验收**：`pnpm vitest run tests/renderer/mail-body.test.ts` 断言净化移除 `<script>`、`on*`、`<form>`、`<base>`；`pnpm exec playwright test tests/e2e/mail-body.spec.ts` 用三封恶意样本（`<script>alert(1)</script>`、`position:fixed` 覆盖、远程图片）断言无弹窗、主界面可点、图片为占位符；快照断言 iframe 的 `sandbox` 字符串**不含** `allow-same-origin`；伪造不同 `source` 的 `message` 事件不改变高度。
- **阻塞**：—

### B-11 · 阅读详情页
- **目标**：详情展示发件人、收件人、抄送、主题、时间、正文、附件、原始头（高级模式折叠）。
- **依赖**：B-03、B-06、B-10
- **文件**：`src/renderer/pages/MailDetail.vue`、`src/main/ipc/mail-get.ts`、`tests/e2e/mail-detail.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/mail-detail.spec.ts` 覆盖正文渲染、附件列表含真实扩展名与大小、点击附件才触发下载、原始头默认折叠且不含 Key/认证头。
- **阻塞**：**V-001**（原始头的结构）。V-003 只影响原始头里有没有 `message_id`、以及线程提示文案，不阻塞本任务。

### B-12 · 列表与标记操作
- **目标**：邮件列表（发件人/主题/时间）与已读、星标、归档的乐观更新与失败回滚。
- **依赖**：B-07
- **文件**：`src/renderer/pages/MailList.vue`、`src/renderer/stores/mail.ts`、`src/main/ipc/mail-flags.ts`、`tests/e2e/mail-list.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/mail-list.spec.ts` 覆盖点击未读行变已读且未读计数变化、星标筛选、归档后从收件箱消失；IPC 失败时 UI 回滚并提示 `DATABASE_ERROR`。
- **阻塞**：—

### B-13 · 同步调度与状态
- **目标**：可见 60s / 失焦 5min / 启动立即 / 每日 full，并把 `sync.run`、`sync.status` 接到界面。三个间隔与两个开关一律读 `settings.get`，缺省回落 §4.2 的默认值。
- **依赖**：B-02、A-14
- **文件**：`src/main/core/sync/scheduler.ts`、`src/main/ipc/sync.ts`、`src/renderer/components/SyncStatus.vue`、`tests/core/scheduler.test.ts`、`tests/e2e/sync-status.spec.ts`
- **验收**：`pnpm vitest run tests/core/scheduler.test.ts`（注入假时钟）覆盖可见/失焦切换后间隔变化、启动立即触发、跨日触发一次 full、settings 改值后下一轮生效、`pollBackgroundSeconds=0` 时失焦不轮询；界面四种状态（已同步 / 同步中 / 失败 / 存在未验证缺口）各有独立渲染，且「收件通道未开启」与「已同步但暂无来信」是两种不同状态（前者引导去域名页，依据 `capabilities.receiving`）；`pnpm exec playwright test tests/e2e/sync-status.spec.ts` 断言离线出现离线条、429 显示重试倒计时。
- **阻塞**：—（V-002 只影响起点提示的取法，V-008 只影响保留期文案；两处先用保守措辞，结论落地后统一改文案）

### B-14 · 启动补偿
- **目标**：启动时补齐关闭期间的缺口：读 `sync_state` → 立即一轮水位扫描；`last_success_at` 为空则走 full。
- **依赖**：B-13
- **文件**：`src/main/core/sync/startup.ts`、`tests/core/startup.test.ts`
- **验收**：`pnpm vitest run tests/core/startup.test.ts` 覆盖有水位走增量、水位缺失走 full、上一轮 `sync_state='failed'` 时仍重试一轮；手工：同步后 `Stop-Process -Force` 强杀，补 1 封新信，重启后 30s 内出现且 `sync_state.last_success_at` 更新。
- **阻塞**：**V-001**

### 阶段 B 出口检查（对应 §9「收件」「搜索」）

| §9 验收项 | 由谁满足 | 复核方式 |
|---|---|---|
| 往 `a@` / `b@` 两个收件地址各发一封，30s 内都出现 | B-02、B-13 | 真实 Key，秒表 + 列表刷新 |
| `address.list` 能分别筛出两个地址 | B-09、B-12 | e2e + 手工 |
| 连续触发同步 3 次，行数不变 | B-01、B-02 | 连点 3 次后 `SELECT COUNT(*)` 比对 |
| 强杀进程后重启，缺口补齐 | B-14 | 手工强杀 + 补信 |
| 含 `<script>` / `position:fixed` / 远程图片的邮件无弹窗、不遮界面、图片占位 | B-10 | 三封样本 e2e |
| 搜「发票」命中（2 字回退） | B-08 | 单元 + 手工 |
| 3 字以上走 FTS 且 1 万封 < 200ms | B-08 | `bench-search.ts` p95 |

---

## 4. 阶段 C — 发件身份、单封发送、回复回退、`unknown` 处置、已发送页

### C-01 · 发件身份仓储
- **目标**：`sender_identities` 的新增、查询、编辑与「默认唯一」约束，落 `identity.list` / `identity.create` / `identity.setDefault` / `identity.update` 四个通道；删除只由域名级联承担，不对外开放；地址本身不可改，改地址等同于新建身份。
- **依赖**：A-06、A-09、A-03
- **文件**：`src/main/core/identities.ts`、`src/main/db/identities.repo.ts`、`src/main/ipc/identity.ts`、`tests/core/identities.test.ts`
- **验收**：`pnpm vitest run tests/core/identities.test.ts` 覆盖非法地址拒绝、域名未验证仍可保存但标记不可用、设默认时旧默认被清且返回新列表、删除域名后级联删除身份且已发出的 `outbound_emails.from_address` 不受影响；`email_address` 唯一冲突返回明确错误；`identity.update` 可改 `displayName` / `replyTo` 且不改地址；四个通道经 `preload` 往返一次，入参非法返回 `INVALID_ARGUMENT`。
- **阻塞**：—

### C-02 · 发件身份页面
- **目标**：身份列表、新增、编辑显示名 / 回复地址、设默认的界面，走 `identity.list` / `identity.create` / `identity.update` / `identity.setDefault`；编辑只开放 `displayName` 与 `replyTo`，地址不可改。
- **依赖**：C-01
- **文件**：`src/renderer/pages/Identities.vue`、`src/renderer/stores/identities.ts`、`tests/e2e/identities.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/identities.spec.ts` 覆盖空态、新增、编辑显示名后列表即时更新、设默认后旧默认失去标记、未验证域名的身份标灰且不可选为 From。
- **阻塞**：—

### C-03 · 草稿与发送记录
- **目标**：`outbound.draft` 落库（幂等键 `send:<id>`、收件人分行存、`references_json`），状态 `draft`。
- **依赖**：A-06、C-01
- **文件**：`src/main/core/outbound.ts`、`src/main/db/outbound.repo.ts`、`src/main/ipc/outbound-draft.ts`、`tests/core/outbound.test.ts`
- **验收**：`pnpm vitest run tests/core/outbound.test.ts` 覆盖重复调用不产生新的幂等键、to/cc/bcc 分行、空收件人拒绝、草稿可再次读取修改；`idempotency_key` 唯一冲突有明确错误。
- **阻塞**：—

### C-04 · 发送执行与状态机
- **目标**：`draft → sending → accepted | failed | unknown`；只有连接被拒 / DNS 失败 / 4xx 参数错误允许自动重试，超时与 5xx 直接 `unknown`。
- **依赖**：C-03、A-08
- **文件**：`src/main/core/send.ts`、`src/main/ipc/outbound-send.ts`、`tests/core/send.test.ts`
- **验收**：`pnpm vitest run tests/core/send.test.ts` 覆盖成功写 `resend_email_id` + `accepted_at` + `audit_logs`；超时 → `unknown` 且不重试；5xx → `unknown`；`ECONNREFUSED` → 重试 3 次后 `failed`；域名不可发时返回 `DOMAIN_NOT_VERIFIED`；同一 `id` 并发两次只有一条进入 `sending`。
- **阻塞**：—（V-007 只决定将来是否启用「带幂等键的自动重试」，不阻塞本任务；交付后状态记 `pending_verification`）

### C-05 · 回复准备与三级回退
- **目标**：`reply.prepare` 按 §6.3 三级回退算 From 并返回 `fallbackReason`，同时产出 `In-Reply-To` / `References`。
- **依赖**：C-01、B-04、S-02
- **文件**：`src/main/core/reply.ts`、`src/main/ipc/reply.ts`、`tests/core/reply.test.ts`
- **验收**：`pnpm vitest run tests/core/reply.test.ts` 覆盖同地址且 `can_send` → 一级；同根域命中 → 二级 + `fallbackReason`；否则默认身份 → 三级 + `fallbackReason`；原信无 `message_id` 时两个头都为空；原信有 references 时**追加**而非覆盖。
- **阻塞**：**V-003（高风险）**。`message_id` 不可得时本任务退化为「不写回复头」，验收改为独立邮件 + 提示。

### C-06 · 写信与回复界面
- **目标**：写信区（From 选择、收件人、CC/BCC、主题、纯文本/富文本、预览）与回复入口，回退时明确提示。
- **依赖**：C-05、C-03
- **文件**：`src/renderer/pages/Compose.vue`、`src/renderer/components/FromFallbackNotice.vue`、`tests/e2e/compose.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/compose.spec.ts` 覆盖非法地址内联错误、域名不可发时发送按钮禁用、二级/三级回退出现明确文案（断言文案里含实际地址）、预览与提交内容一致。
- **阻塞**：—（回复头由 C-05 产出；V-003 只影响「线程关系不确定」的提示文案，随 S-02 结论调整，不改本任务结构）

### C-07 · `unknown` 人工处置
- **目标**：`outbound.resolveUnknown` 两个出口：确认未发出 → 新建记录重发；标记为已发送（人工接受）→ `status='accepted'` + `resend_email_id=NULL` + `error_code='MANUAL_ACCEPTED'` + `accepted_at=now()`，停止追踪。
- **依赖**：C-04
- **文件**：`src/main/core/resolve-unknown.ts`、`src/main/ipc/outbound-resolve.ts`、`tests/core/resolve-unknown.test.ts`
- **验收**：`pnpm vitest run tests/core/resolve-unknown.test.ts` 覆盖重发生成新记录且旧记录保持 `unknown`、`idempotency_key` 不同；标记后 `status='accepted'` 且 `resend_email_id IS NULL`、`error_code='MANUAL_ACCEPTED'`、不再出现在待处置列表；`SELECT ... WHERE status='accepted' AND error_code='MANUAL_ACCEPTED'` 能区分人工与真实接受；对非 `unknown` 记录调用返回错误；两个出口都要求显式确认参数。
- **阻塞**：—

### C-08 · 已发送页
- **目标**：展示发件地址、收件人、主题、状态、接受时间 / 投递时间、错误详情，草稿可续编。
- **依赖**：C-04、C-03
- **文件**：`src/renderer/pages/Outbound.vue`、`src/main/ipc/outbound-list.ts`、`tests/e2e/outbound.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/outbound.spec.ts` 覆盖五种状态各自文案、`accepted` 与投递时间分列两行、无投递事件时投递时间显示「未知」、`error_code='MANUAL_ACCEPTED'` 的行显示「接受（人工确认）」且与真实接受可区分、`unknown` 行给出两个人工出口、草稿点击进入写信区。
- **阻塞**：—（投递事件来源不存在，`delivered_at` 按「未知」展示，属既定行为）

### C-09 · 发送错误映射与审计
- **目标**：Provider 错误映射到 `AppErrorCode`，发送相关写操作落 `audit_logs`。
- **依赖**：C-04
- **文件**：`src/main/resend/errors.ts`、`src/main/core/audit.ts`、`tests/resend/errors.test.ts`
- **验收**：`pnpm vitest run tests/resend/errors.test.ts` 覆盖 401 / 403 / 422 / 429 / 5xx / 超时 / `ECONNREFUSED` 的映射表；接受（accepted）后 `audit_logs` 有一行 `actor='user'` 且不含正文与 Key；日志 `grep` 无 Key。
- **阻塞**：—

### 阶段 C 出口检查（对应 §9「发件」）

| §9 验收项 | 由谁满足 | 复核方式 |
|---|---|---|
| 从可发的 `a@<该收件通道的域>` 回复，From 就是该地址 | C-05、C-06 | FakeProvider 断言 + 真实域名手工一封 |
| 收件子域不可发时落到同根域身份且写信区有明确提示 | C-05、C-06 | FakeProvider 造 `can_send=0` 的子域；真实环境依赖未决项 3 的域名组合 |
| 拔网发送记为 `unknown`，不出现第二条，不自动重发 | C-04、C-07 | 断网后点发送，查 `outbound_emails` 行数与状态 |
| 发送成功记录能区分 `accepted` 与 `delivered`，无事件时显示未知 | C-08 | 已发送页断言；投递列在有事件前保持「未知」 |

---

## 5. 阶段 D — 回收站、备份恢复、托盘、错误分类、打包

### D-01 · 软删除与回收站
- **目标**：`mail.softDelete` / `mail.restore` + 回收站 folder，恢复后内容完好。
- **依赖**：B-07、B-12
- **文件**：`src/main/core/trash.ts`、`src/main/ipc/mail-trash.ts`、`src/renderer/pages/Trash.vue`、`tests/e2e/trash.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/trash.spec.ts` 覆盖删除后收件箱不见、回收站可见、恢复后原位且正文/附件/星标保留；`deleted_at` 恢复为 NULL 后 FTS 仍可命中。
- **阻塞**：—

### D-02 · 清空回收站与孤儿清理
- **目标**：事务删行 → 收集附件路径 → 后台删文件（重试 3 次）→ 启动时清扫孤儿文件。
- **依赖**：D-01、B-06
- **文件**：`src/main/core/purge.ts`、`tests/core/purge.test.ts`
- **验收**：`pnpm vitest run tests/core/purge.test.ts` 覆盖删行与删文件分离（删文件失败时行已删且记 `audit_logs`）、重试 3 次仍失败保留日志、孤儿扫描只删 `attachments/` 下无对应行的文件；手工：清空后 `Test-Path userData/attachments/<emailId>` 为 False。
- **阻塞**：—

### D-03 · 导出
- **目标**：`VACUUM INTO` 快照 + `attachments/` + `manifest.json`（版本、行数、文件哈希）打包 zip。
- **依赖**：A-06、B-06
- **文件**：`src/main/core/backup/export.ts`、`src/main/ipc/backup.ts`、`tests/core/backup-export.test.ts`
- **验收**：`pnpm vitest run tests/core/backup-export.test.ts` 覆盖 manifest 行数与 DB 一致、哈希可复核、zip 内 `grep re_` 为 0、目标已存在时拒绝覆盖；手工导出后在资源管理器可见 zip。
- **阻塞**：—

### D-04 · 恢复
- **目标**：校验 manifest 与 schema 版本 → 当前库自动快照 → 替换 → 核对行数与附件数。
- **依赖**：D-03
- **文件**：`src/main/core/backup/restore.ts`、`tests/core/backup-restore.test.ts`
- **验收**：`pnpm vitest run tests/core/backup-restore.test.ts` 覆盖 schema 版本不匹配拒绝并保留原库、manifest 哈希不符拒绝、行数或附件数不符拒绝、成功恢复后行数与附件数与 manifest 一致、恢复前自动快照文件存在；不做账户归属校验（备份不含凭据）；手工：导出 → 换路径 → 恢复 → `mail.list` 总数一致。
- **阻塞**：—

### D-05 · 托盘与关窗行为
- **目标**：关窗退出或最小化到托盘（可配置），托盘菜单提供显示、同步、打开数据目录、退出；配置项读写走 `settings.*`。
- **依赖**：A-13、B-13、A-14
- **文件**：`src/main/tray.ts`、`src/main/lifecycle.ts`、`src/renderer/pages/Settings.vue`、`tests/main/tray.test.ts`
- **验收**：托盘模式关闭窗口后进程存活、点击托盘恢复窗口；退出模式关闭窗口后进程退出；改 `closeToTray` 后重启仍生效；设置页可改三个轮询字段且越界值被 clamp；`tests/main/tray.test.ts` 断言「打开数据目录」调用 `shell.openPath(app.getPath('userData'))` 且不经过 IPC。
- **阻塞**：—

### D-06 · 错误分类与用户可见行为
- **目标**：§8 的错误码统一映射到横幅 / 内联 / 对话框，`UNKNOWN_ERROR` 展示 requestId。
- **依赖**：C-09
- **文件**：`src/renderer/components/ErrorBanner.vue`、`src/renderer/lib/errors.ts`、`tests/e2e/errors.spec.ts`
- **验收**：`pnpm exec playwright test tests/e2e/errors.spec.ts` 用 FakeProvider 逐项注入 §8 全部错误码，断言对应 UI 位置与要素（红色横幅 / 内联 / 对话框 + 日志路径 / requestId 可见）。
- **阻塞**：—（`INVALID_ARGUMENT` 由 A-03 定义，本任务只负责把它映射到界面）

### D-07 · 打包与安装验收
- **目标**：electron-builder 产出 Windows 安装包，干净环境安装可启动。
- **依赖**：C-08、D-06
- **文件**：`electron-builder.yml`、`package.json`、`docs/release.md`
- **验收**：`pnpm build && pnpm dist` 产出安装包；在未装依赖的 Windows 环境（或全新用户配置）安装后启动、配 Key、列出域名；`Measure-Command` 记录冷启动 < 3s；卸载后 `userData` 保留且可再次安装读取。
- **阻塞**：—

### D-08 · 安全回归套件
- **目标**：把 §7 十条不变量落成可重复执行的回归套件。
- **依赖**：B-10、A-07、D-02、D-07
- **文件**：`tests/security/*.spec.ts`、`docs/security-checklist.md`、`package.json`（`test:security`）
- **验收**：`pnpm test:security` 逐条打印 PASS；Key 泄漏项在 DevTools、`strings mail.db`、日志、导出 zip 四处检索命中数均为 0；iframe 项断言 `sandbox` 字符串与 CSP；附件项用路径穿越样本断言拒绝；重复提交不产生第二条发送记录。
- **阻塞**：—

### 阶段 D 出口检查（对应 §9「数据」+「工程」复测）

| §9 验收项 | 由谁满足 | 复核方式 |
|---|---|---|
| 删除 → 回收站可见 → 恢复 → 内容完好 | D-01 | e2e + 手工 |
| 清空回收站后 DB 行消失且附件文件不存在 | D-02 | `Test-Path` + `SELECT COUNT(*)` |
| 导出后在另一路径恢复，邮件数与附件数一致 | D-03、D-04 | 手工双路径 + manifest 比对 |
| 可安装、冷启动 < 3s 复测 | D-07 | 干净环境安装 + `Measure-Command` |
| Key 不泄漏（DevTools / 日志 / DB / 备份） | A-07、D-03、D-08 | `pnpm test:security` |

---

## 6. 未决问题

1. **六项待验证的闭环情况（2026-11-07 更新）**。V-001 / V-002 / V-003 / V-004 已由 S-01～S-03 产出结论；
   V-007 与 V-008 后来补了探针（`spikes/v007-idempotency.ts`、`spikes/v008-retention.ts`，结论见 `docs/spikes/V-007.md` / `V-008.md`），
   但各自留有一处未测：V-007 的 key 有效期、V-008 的硬保留期。依赖这两点的实现或文案仍只能写 `pending_verification`。
2. **V-007 只影响未来，不影响 v1 行为**。v1 按 ADR-0004 不启用「超时自动重试」，所以 V-007 的结果只决定将来是否升级，当前不得据此改动状态机。
   补测后可以进一步收窄：带幂等键 + 同 payload 的重试是安全的，但仍须设时间窗——key TTL 未测，超窗重放会退化为新请求。
3. **V-005（发件域与收件子域的组合）不在 §10 的阻塞清单里**，但阶段 C 的「子域不可发 → 落同根域」在真实环境的命中率依赖它。实测成本约一次 DNS 配置，是否补测需要你定。
4. **V-011（`safeStorage` 在 Windows 重启 / 换用户后的行为）未被 §10 列为阻塞**。A-07 只验证同会话与同用户重启；换用户后的可读性未知，不建议在文案上承诺「换机可恢复」。
5. **每日 full 扫描的调度归属未规定**。B-13 采用主进程定时器判定跨日；如果机器长期不关机，可能比「每次启动判定」多跑，是否可接受未定。
6. **迟到回复不回溯会产生同一会话两行 `thread_id`**（§6.1 明文允许）。UI 是否要提示「线程关系不确定」，`v1-scope.md` 没有规定，B-04 / B-11 目前不提示。

## 7. 已拍板（2026-11-06）

五项已写入 `docs/v1-scope.md` 与 `CONTEXT.md`，本规格、契约与术语表不再有冲突。

| # | 决策 | 落地方式 | 任务 |
|---|---|---|---|
| **D1** | 补通道，不动其余契约 | 追加 `identity.list` / `identity.create` / `identity.setDefault` / `identity.update` / `settings.get` / `settings.set`；新增错误码 `INVALID_ARGUMENT`。§5 由 24 条增至 30 条。**不**追加身份删除（只由域名级联）；地址不可改，`displayName` 与 `replyTo` 可改 | A-03、A-14、C-01、C-02、D-05 |
| **D2** | 数据目录固定 | 固定 `app.getPath('userData')`，删掉首启的目录选择；`backup.export` 的目标路径仍由用户指定 | A-11、D-03 |
| **D3** | `folder` 枚举收敛到收件侧 | 只取 `inbox`、`archived`、`starred`、`trash`，全部作用于 `received_emails`；已发送与草稿走 `outbound.list`，不并入 `mail.list` | B-07、C-08、D-01 |
| **D4** | 「标记为已发送」复用 `accepted` | `status='accepted'` + `resend_email_id=NULL` + `error_code='MANUAL_ACCEPTED'` + `accepted_at=now()`；用 `error_code` 区分人工与真实接受，DDL 不动 | C-07、C-08 |
| **D5** | 恢复不校验账户归属 | 只校验 manifest 版本、schema 版本、文件哈希、行数与附件数；备份不含凭据，无从判定账户 | D-04 |

D4 的副作用要在文案上认下来：`accepted` 现在有两种来源，已发送页必须把人工标记显示为「接受（人工确认）」，不能与真实接受混成同一个词。

## 8. 最可能返工的一处

**V-003 与它牵动的「会话归并 + 回复头」链条。**

理由：`thread_id` 落在已定稿的 `received_emails` 里，被 B-04（写入规则）、C-05（回复头）、C-08（已发送页展示）三处共享。若 S-02 实测 `headers` 拿不到 `Message-ID`：

- `thread_id` 从「会话」退化为「单封」（回落 `resend_email_id`），B-04 的入参与测试全改；
- C-05 的 `In-Reply-To` / `References` 两个字段直接不写，C-05 的验收和 C-06 的回复界面文案都要重做；
- 因为 DDL 冻结、不能加字段补 `references`，退化只能落在写入规则和 UI 提示上，返工面横跨 B、C 两个阶段。

这也是唯一一处「结论不同 → 任务清单要重排」的项，其余待验证项只影响单个任务的入参或文案。
