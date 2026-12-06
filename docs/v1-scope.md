# V1 规格（施工版）

> 状态：已定稿，待实现 / 部分待验证
> 用途：`/to-spec` 的输入。本文件给出范围、数据模型、IPC 契约、流程、安全不变量与验收口径。
> 配套：`CONTEXT.md`（领域术语）、`docs/adr/`（不可逆决策）、`Resend Local Mail Client 技术设计案.md`（实现细节背景）。
> 冲突时以本文件与 `docs/adr/` 为准。
> 修订 2026-11-06：补 6 个通道（`identity.list/create/setDefault/update`、`settings.get/set`，§5 共 30 条）、`mail.list.folder` 枚举、`INVALID_ARGUMENT`、`unknown` 人工标记落点与展示口径、恢复校验口径。见 §5 / §6.4 / §6.6 / §8。

## 1. 问题与目标

**问题。** 用自己域名收信的开发者，需要一个地方看到「发到任意前缀地址的信」。Resend 控制台按邮件列表展示，不提供按收件地址归档、本地检索与长期保存。

**目标。** 一个 Windows 本地应用：Catch-all 收件 → 本地归档 → 可读可搜 → 能从可用地址单封回复。

**用户。** 单人自用，一个 Resend 账户，一台机器。可能开源，因此不假设对方和你共用同一个账户或同一个域名。

**成功标准。** 用户配好域名后，往 `任意前缀@收件域名` 发一封信，30 秒内在应用里看到完整正文与内嵌图片；按该地址能筛出全部历史；能从该地址回信且对方看到的是同一地址（当该地址可发信时）。

**明确的非目标。** 不是邮件服务器，不提供 IMAP/SMTP，不做多用户协作，不承诺无限存储，不绕过 Resend 的配额与反滥用策略。

## 2. 范围

### 2.1 在范围内

- 域名：列出、创建、展示 DNS 记录、手动验证、显示状态。
- 收件：Catch-all 单一路径，轮询拉取，正文与内嵌图片入库，附件按需。
- 阅读：列表、详情、已读、星标、归档、回收站、按地址筛选、全文搜索。
- 发件：多发件身份、单封发送、回复（三级 From 回退）、发送记录与状态。
- 数据：软删除、快照导出与恢复。
- 凭据：`safeStorage` 存储，主进程独占。
- 生命周期：关窗退出或最小化到托盘（可配置）、单实例、启动补偿。
- 后台驻留：托盘常驻、来信系统通知（可开关、可自定义音效）、开机自启（可配置）。

### 2.2 不在范围内

批量发送、退订与抑制名单、Resend Inboxes、Agent 工具层与 MCP、服务端删除、DNS 自动修改、Webhook 接收、多 Resend 账户、多语言界面。

## 3. 系统结构

单包 electron-vite，进程边界两条：主进程做所有 IO，渲染进程只画界面。

```text
src/
  main/            窗口、IPC 注册、生命周期、单实例
  main/core/       同步、发送、回复、删除、备份（不依赖 Electron）
  main/db/         better-sqlite3 连接、迁移、仓储函数
  main/resend/     ResendProvider 实现；SDK 只在此层出现
  preload/         contextBridge 暴露白名单方法
  renderer/        Vue 3 + Pinia
  shared/          Zod schema、IPC 契约类型、领域类型
```

约束：

- Renderer 不持有 API Key，不直接访问 Resend，不读写任意文件。
- `contextIsolation: true`、`nodeIntegration: false`、sandbox 开启。
- IPC 只有白名单通道；每个通道的入参在主进程侧再过一次 Zod。
- `core/` 与 `db/` 不 import `electron`，便于单测。

## 4. 数据模型

SQLite，WAL，`foreign_keys = ON`。迁移按版本号顺序执行，记录在 `schema_meta`。

```sql
CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  resend_domain_id TEXT NOT NULL UNIQUE,
  domain_name TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('sending','receiving','both')),
  can_send INTEGER NOT NULL DEFAULT 0,
  can_receive INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN
    ('not_configured','pending_dns','verifying','verified','failed','unknown')),
  dns_snapshot TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sender_identities (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  email_address TEXT NOT NULL UNIQUE,
  display_name TEXT,
  reply_to TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE received_emails (
  id TEXT PRIMARY KEY,
  resend_email_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT,
  html_body TEXT,
  search_text TEXT NOT NULL DEFAULT '',
  headers_json TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  received_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  sync_status TEXT NOT NULL DEFAULT 'complete'
    CHECK (sync_status IN ('complete','partial','failed')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_received_at ON received_emails(received_at DESC);
CREATE INDEX idx_received_thread ON received_emails(thread_id);
CREATE INDEX idx_received_message_id ON received_emails(message_id);

CREATE TABLE email_recipients (
  email_id TEXT NOT NULL REFERENCES received_emails(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('to','cc','bcc')),
  PRIMARY KEY (email_id, address, kind)
);
CREATE INDEX idx_recipients_address ON email_recipients(address, email_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL REFERENCES received_emails(id) ON DELETE CASCADE,
  resend_attachment_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  size INTEGER,
  local_path TEXT,
  download_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (download_status IN ('pending','done','failed','skipped')),
  error_message TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (email_id, resend_attachment_id)
);
CREATE INDEX idx_attachments_email ON attachments(email_id);

CREATE TABLE outbound_emails (
  id TEXT PRIMARY KEY,
  resend_email_id TEXT,
  from_address TEXT NOT NULL,
  from_display_name TEXT,
  reply_to TEXT,
  subject TEXT NOT NULL DEFAULT '',
  html_body TEXT,
  text_body TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('draft','sending','accepted','unknown','failed')),
  idempotency_key TEXT NOT NULL UNIQUE,
  error_code TEXT,
  error_message TEXT,
  in_reply_to TEXT,
  references_json TEXT,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  delivered_at TEXT,
  deleted_at TEXT
);
CREATE INDEX idx_outbound_status ON outbound_emails(status);

CREATE TABLE outbound_recipients (
  outbound_id TEXT NOT NULL REFERENCES outbound_emails(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('to','cc','bcc')),
  PRIMARY KEY (outbound_id, address, kind)
);

CREATE TABLE sync_state (
  resource TEXT PRIMARY KEY,
  last_seen_id TEXT,
  last_success_at TEXT,
  last_attempt_at TEXT,
  status TEXT NOT NULL,
  error_message TEXT
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('user','system')),
  target TEXT,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

全文索引：

```sql
CREATE VIRTUAL TABLE email_fts USING fts5(
  subject, search_text,
  content='received_emails', content_rowid='rowid',
  tokenize='trigram'
);
```

`email_fts` 由 `received_emails` 的 AI/AD/AU 触发器维护。`search_text` 在入库时由 `text_body` 或去标签后的 `html_body` 计算，**不**写入 HTML 标签。

索引与查询规则：

- 收件地址一律以小写归一化后写入 `email_recipients.address`；展示时用原始地址。
- 搜索词长度 ≥ 3 走 `email_fts MATCH`；< 3 走 `search_text LIKE '%q%'`。
- 列表默认过滤 `deleted_at IS NULL`。

## 5. IPC 契约

统一信封：

```ts
type Ok<T> = { ok: true; data: T };
type Err = { ok: false; error: { code: AppErrorCode; message: string } };
type Result<T> = Ok<T> | Err;
```

通道（全部 `invoke`，主进程逐个 Zod 校验）：

| 通道 | 入参 | 出参 |
|---|---|---|
| `credential.status` | — | `{ configured: boolean }` |
| `credential.set` | `{ apiKey }` | `{ verified: boolean }` |
| `credential.clear` | — | `void` |
| `domain.list` | — | `Domain[]` |
| `domain.create` | `{ domainName }` | `Domain` |
| `domain.verify` | `{ id }` | `Domain` |
| `sync.run` | `{ full?: boolean }` | `{ inserted, scanned }` |
| `sync.status` | — | `{ state, lastSuccessAt, error }` |
| `mail.list` | `{ folder, address?, query?, cursor?, limit? }` | `{ rows, nextCursor }` |
| `mail.get` | `{ id }` | `MailDetail` |
| `mail.openLink` | `{ url }` | `void` |
| `mail.setFlags` | `{ id, isRead?, isStarred?, isArchived? }` | `void` |
| `mail.softDelete` | `{ id }` | `void` |
| `mail.restore` | `{ id }` | `void` |
| `mail.emptyTrash` | — | `{ removed, filesDeleted }` |
| `mail.permanentDelete` | `{ id }` | `{ filesDeleted }`（随 #14.8 落地，写墓碑防同步复活，总计 36 条通道） |
| `address.list` | — | `{ address, count, lastReceivedAt }[]` |
| `address.setPreference` | `{ address, isPinned?, isHidden? }` | `AddressSummary[]`（14.7 落地） |
| `attachment.download` | `{ attachmentId }` | `{ localPath }` |
| `attachment.reveal` | `{ attachmentId }` | `void` |
| `outbound.draft` | `OutboundDraft` | `{ id }` |
| `outbound.send` | `{ id }` | `{ status }` |
| `outbound.list` | `{ cursor?, limit? }` | `{ rows, nextCursor }` |
| `outbound.resolveUnknown` | `{ id, decision }` | `void` |
| `reply.prepare` | `{ emailId }` | `{ from, fallbackReason? }` |
| `backup.export` | `{ targetPath }` | `{ path, counts }` |
| `backup.restore` | `{ sourcePath }` | `{ counts }` |
| `identity.list` | — | `SenderIdentity[]` |
| `identity.create` | `{ emailAddress, displayName?, replyTo?, isDefault? }` | `SenderIdentity` |
| `identity.setDefault` | `{ id }` | `SenderIdentity[]` |
| `identity.update` | `{ id, displayName?, replyTo? }` | `SenderIdentity` |
| `identity.delete` | `{ id }` | `SenderIdentity[]`（随 #14.7 落地，总计 34 条通道） |
| `settings.get` | — | `AppSettings` |
| `settings.set` | `{ patch: Partial<AppSettings>`（不含 `notifySoundPath`）`}` | `AppSettings` |
| `settings.pickSound` | — | `{ filename } \| null`（用户取消返回 null；随 #14 落地，#12–#13 期间契约保持 31 条） |
| `settings.soundData` | — | `{ mime, dataUri } \| null`（随 #14 落地，#12–#13 期间契约保持 31 条） |

不在上表的通道一律不存在。`preload` 只暴露这些方法名，不暴露 `ipcRenderer`。

三条附带约定：

- `mail.list` 的 `folder` 只取 `inbox | unread | archived | starred | trash`，全部作用于 `received_emails`。已发送与草稿走 `outbound.list`，不并入 `mail.list`——否则同一通道要返回两种行形状。
- `AppSettings` 字段：`pollVisibleSeconds`（10–600，默认 10）、`pollBackgroundSeconds`（0–1800，0 表示失焦不轮询；后台默认 60，见 ADR-0005 2026-12-01 修订）、`syncOnLaunch`、`dailyFullScan`、`autoDownloadAttachments`（默认 `true`）、`closeToTray`、`launchOnStartup`、`notifyOnNewMail`、`notifyOnlyWhenHidden`、`notifySound`（`off`/`system`/`custom`）。主进程按范围 clamp 后再落库。
- 通知音效的路径由主进程独占：`settings.pickSound` 打开文件对话框，在主进程保存路径并仅返回 `{ filename }` 供设置页展示，绝不暴露绝对路径；渲染进程需要播放时调 `settings.soundData` 拿 `data:` URI，或调 `settings.pickSound` 选新文件。`settings.set` 不接受路径，避免渲染进程指定任意文件（§7.2）。
- 开机自启写注册表 `HKCU\...\Run`，值只能是当前可执行文件路径；打包前后路径不同，dev 下不启用，只在打包验收里测。
- 入参未通过 Zod 校验时返回 `INVALID_ARGUMENT`，不进 `core/`。

### 5.1 `mail.openLink`

§7.6 要求「正文内链接需确认后才交给系统浏览器」，而 `shell.openExternal` 只在主进程可用。把 `shell`
暴露给渲染进程会直接违反 §7.2（Renderer 只能通过白名单通道通信），所以这条规则**无法**在没有通道的前提下实现。
`mail.openLink` 就是这条规则的落地方式，不是新功能：

- 入参只有 `{ url }`，没有目标窗口、没有选项、没有 shell 参数。
- 二次筛查在主进程（`src/main/external-links.ts`）：只接受 `http(s)` 与 `mailto`，长度上限与 Zod 的
  `max` 共用同一个常量。用户确认发生在渲染进程，这是**第二道**闸门，而不是唯一一道。
- 协议被拒时返回 `UNKNOWN_ERROR`（不是 `INVALID_ARGUMENT`：入参是合法的，是策略拒绝），
  详情留在日志里，不把 shell 的本地路径回显给用户。

## 6. 核心流程

### 6.1 收件同步

```text
启动 → 读 sync_state → 拉第 1 页（limit 50）
  → 逐条比对 resend_email_id
     已存在 → knownStreak++；knownStreak ≥ 3 → 停止
     不存在 → 取详情 → 归并 thread_id → 事务写入（邮件 + 收件人 + 附件元数据）
              → 下载 cid 图片 → knownStreak = 0
  → has_more 且有下一页 → 继续
  → 写 sync_state（last_success_at、last_seen_id）
```

规则：

1. 单条失败不中止整轮；该条标 `sync_status='failed'`，其余继续。
2. 单页请求失败（网络/429）→ 指数退避重试 3 次（1s/4s/16s），仍失败则本轮结束并标 `sync_state='failed'`。
3. 每日一次 `full`：忽略 knownStreak，翻到 `has_more=false`。
4. 进程启动时若存在 `sending` 的发送记录，降级为 `unknown`。
5. 同一 `resend_email_id` 只出现一行（唯一约束兜底）。

`thread_id` 归并：

```text
refs = headers.References（逆序）
找到第一个 message_id ∈ 本地 received_emails → thread_id = 该行.thread_id
否则 in_reply_to 命中 → 同上
否则 thread_id = 本条 message_id ?? 本条 resend_email_id
```

迟到邮件不回溯。

### 6.2 正文入库

1. `receiving.get()` 取 `html` / `text` / `headers`。
2. `search_text` = `text`，没有则 HTML 去标签。
3. `cid:` 图片在入库事务后下载并转 `data:` URI 存储，单图上限 5 MB。
4. 远程图片默认允许在沙箱 iframe 内按原宽高比加载（`normaliseImageDimensions` 防止内联固定尺寸压扁图片），不再强替换为占位符。

### 6.3 回复

```text
reply.prepare(emailId)
  from = 第一封命中如下条件的发件身份：
    1) 地址 == 原信命中的收件地址，且其域名 can_send
    2) 地址所属根域相同，且 can_send
    3) 默认发件身份
  fallbackReason = 落到 2/3 时的原因，用于界面提示
```

头字段：`In-Reply-To = 原 message_id`；`References = 原 references + message_id`；原信无 `message_id` 时两者都不写。

### 6.4 发送

```text
draft →（用户确认）→ sending → accepted | failed | unknown
```

- `unknown` 是终态，除非用户选择「确认未发出，重发」（生成新记录，旧记录保留）或「标记为已发送」。
- 「标记为已发送」写 `status='accepted'`、`resend_email_id=NULL`、`error_code='MANUAL_ACCEPTED'`、`accepted_at=now()`；用 `error_code` 与真实接受区分，不新增字段。
- 人工接受的记录在已发送页必须显示为「接受（人工确认）」，不得与真实接受共用同一文案。
- 发件身份的 `display_name` 与 `reply_to` 可改（`identity.update`）；地址本身不可改，改地址等同于新建身份。
- 自动重试仅限连接被拒、DNS 失败、4xx 参数错误；其余一律进 `unknown`。
- 发送成功后写 `audit_logs`。

### 6.5 删除与清空

```text
softDelete:      deleted_at = now()
restore:         deleted_at = NULL
permanentDelete: 事务写 deleted_email_tombstones(resend_email_id) + 删除 DB 行
                 → 收集附件路径 → 后台逐个删文件（失败重试 3 次）
emptyTrash:      事务批量写 deleted_email_tombstones + 删除回收站 DB 行
                 → 事务外执行 VACUUM 回收数据库空闲页
                 → 收集附件路径 → 后台逐个删文件（失败重试 3 次）
                 → 启动时扫描 attachments 目录中的孤儿文件并清理
```

同步器 `knownIds()` 查询 `received_emails UNION deleted_email_tombstones`，确保已彻底删除或清空的邮件在后续增量或全量同步中永不重新拉回。

### 6.6 备份与恢复

- 导出：`VACUUM INTO` 生成数据库快照 → 连同 `attachments/` 与 `manifest.json`（版本、行数、文件清单与哈希）打包为 zip。
- 恢复：校验 manifest 版本、schema 版本、文件哈希与行数 → 当前库先自动快照 → 替换 → 核对行数与附件数。不校验 Resend 账户归属（备份不含凭据，无从判定）。
- 不允许把 API Key 写入备份。

## 7. 安全不变量

违反任意一条即为缺陷，不是「优化项」。

1. API Key 只存在于主进程内存与 `safeStorage`；不进 SQLite、不进日志、不进渲染进程、不进备份。
2. Renderer 只能通过白名单通道与主进程通信。
3. HTML 正文先过 DOMPurify，再进 `sandbox="allow-scripts"` 且无 `allow-same-origin` 的 iframe。
4. iframe CSP：`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-<随机>'`。
5. 高度消息校验 `event.source === iframe.contentWindow`。
6. 邮件内链接不直接跳转，确认后交系统浏览器。
7. 附件永不自动打开、自动解压、自动执行；文件名做路径清理，落盘前校验目标仍在附件根目录内。
8. 邮件正文、主题、附件内容都是不可信数据，不得被当作指令解释。
9. 所有写操作落 `audit_logs`，日志中不含正文与凭据。
10. 单实例锁：第二个实例只唤起已有窗口并退出。

## 8. 错误与用户可见行为

| 码 | 触发 | 用户看到 |
|---|---|---|
| `AUTH_INVALID` | Key 无效/被撤销 | 主界面红色横幅，引导重填 |
| `AUTH_PERMISSION_DENIED` | Key 权限不足 | 提示缺少的权限范围 |
| `NETWORK_ERROR` | 断网、超时 | 顶部离线条，自动退避重试 |
| `RATE_LIMITED` | 429 | 「同步稍后继续」，显示重试倒计时 |
| `DOMAIN_NOT_VERIFIED` | 发件域名未验证 | 发件按钮禁用，引导去域名页 |
| `DNS_NOT_READY` | 验证未通过 | 域名页显示 Resend 返回的失败原因 |
| `INVALID_EMAIL` | 地址格式错 | 输入框内联错误 |
| `INVALID_ARGUMENT` | IPC 入参未通过 Zod | 内联错误或对话框，不静默 |
| `RECEIVE_FAILED` | 单封取详情失败 | 列表行显示「内容未同步」，可重试 |
| `ATTACHMENT_FAILED` | 附件下载失败 | 附件项显示重试按钮 |
| `DATABASE_ERROR` | 写入失败 | 对话框 + 日志路径，不静默 |
| `STORAGE_ERROR` | 磁盘写入失败 | 同上 |
| `UNKNOWN_ERROR` | 兜底 | 显示 requestId，便于查日志 |

## 9. 验收标准

每条都可在本地复现，不依赖人工判断。

**工程**

- 冷启动 < 3s；`schema_meta` 迁移可重复执行且幂等。
- Renderer 的 `window` 与 DevTools 中检索不到 Key；日志文件全文检索不到 Key。
- 第二个实例启动后只唤起已有窗口。

**收件**

- 往 `a@收件域`、`b@收件域` 各发一封，30 秒内都出现，`address.list` 能分别筛出。
- 连续触发同步 3 次，邮件行数不变。
- 强杀进程后重启，缺口补齐；`sync_state` 记录成功时间。
- 一封正文含 `<script>alert(1)</script>`、`position:fixed` 覆盖、远程图片的邮件：无弹窗、主界面不被遮挡、图片显示为占位符。

**搜索**

- 搜「发票」能命中（2 字回退路径）；搜 3 字以上词走 FTS 且 < 200ms（1 万封）。

**发件**

- 从 `a@收件域`（该域可发）回复，From 就是 `a@收件域`。
- 收件子域不可发时，自动落到同根域身份，且写信区有明确提示。
- 拔网后发送：记录为 `unknown`，不出现第二条记录，不自动重发。
- 发送成功记录能区分 `accepted` 与 `delivered`（无事件时后者显示「未知」）。

**数据**

- 删除 → 回收站可见 → 恢复 → 内容完好。
- 清空回收站后，DB 行消失且附件文件不存在。
- 导出后在另一路径恢复，邮件数与附件数一致。

**后台驻留**

- 托盘模式关窗后进程存活，托盘菜单能恢复窗口；退出模式关窗即退出。
- 一轮同步进来 3 封新信，只弹 1 条汇总通知（不是 3 条），点击后窗口打开并定位到收件箱。
- 通知开关关闭后不再弹；`notifyOnlyWhenHidden` 打开时窗口在前台不弹。
- 自定义音效：选一个本地文件后能试听；文件被删除后回落 `system` 并提示，不静默失败。
- 开机自启打开后注册表项指向当前可执行文件，关闭后被移除；仅在安装包上验收。

## 10. 待验证（阻塞项）

实现前必须先测，否则相关字段只能按「可能不存在」处理。

| 编号 | 事项 | 影响 |
|---|---|---|
| V-001 | SDK 的 `receiving.list/get/attachments` 方法名与返回形状 | Provider 接口签名 |
| V-002 | 列表排序与游标语义 | 只影响翻页起点提示，不影响正确性 |
| V-003 | `headers` 中是否可得 `Message-ID` | 会话归并能否成立；不可得时退化为「按 `In-Reply-To` 字符串关联」 |
| V-004 | Inbox 与 Catch-all 路由关系 | 仅影响 ADR-0001 的前提复核 |
| V-007 | 幂等键支持范围 | 决定 `unknown` 何时升级为自动重试 |
| V-008 | 服务端保留期 | 决定附件按需策略的提示文案 |

未验证项一律标 `pending_verification`，不得写入「已验证」。

实测状态（2026-11-06 / 11-07，SDK `resend@6.37.0`）：

| 编号 | 状态 | 结论落点 |
|---|---|---|
| V-001 | 已闭环 | `docs/spikes/V-001.md` |
| V-002 | 已闭环（排序降序 + `after` 排他游标） | `docs/spikes/V-001.md` §3 |
| V-003 | 已闭环（三件套全部可得） | `docs/spikes/V-003.md` |
| V-004 | 已闭环（Inbox 来信**仍**进 Catch-all 列表） | `docs/spikes/V-004.md` |
| V-007 | 部分闭环（发送路径实测；key 有效期未测） | `docs/spikes/V-007.md` §4 |
| V-008 | 部分闭环（链接 1h 且可重签；硬保留期只给出下界 15.4 h） | `docs/spikes/V-008.md` §4 |

仍属未验证的部分只有两处：**V-007 的 key 有效期**与 **V-008 的硬保留期**。
凡依赖这两者的实现或文案，状态仍写 `pending_verification`。

## 11. 构建阶段

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| A | 骨架、IPC、迁移、凭据、域名页、`pnpm smoke` | 能列出真实域名；Key 不泄漏；迁移幂等 |
| B | 同步、正文、内嵌图片、附件按需、列表/详情/搜索/按地址筛选、沙箱渲染 | 第 9 节「收件」「搜索」全绿 |
| C | 发件身份、单封发送、回复回退、`unknown` 处置、已发送页 | 第 9 节「发件」全绿 |
| D | 回收站、备份恢复、托盘、错误分类、打包 | 第 9 节「数据」全绿 + 可安装 |

每阶段结束应用可启动可用，不存在半截功能。阶段内不得夹带无关重构。
