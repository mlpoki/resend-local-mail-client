> **状态：V1 不采纳。**
> 本文档曾要求把 Inboxes 作为可选收件模块引入。经 V1 定稿评审，决定**不接入**：
> 收件只保留 Catch-all 一条路径，Inboxes 降级为待实测项。理由见 `docs/adr/0001-no-resend-inboxes.md`。
> 下文第 3、4 节（套餐约束、域名可替换性）仍然有效；第 5 节的阶段安排与第 6 节的实测清单保留作背景，
> 其中 Inboxes 相关的实测合并为 V-004。以下内容仅作背景保留，不再构成 V1 需求。

## V1.0 补充修订：Resend Inboxes 兼容性

### 1. 架构原则

原 V1 的 Emails API + Receiving API 架构继续作为基础实现，不得因为引入 Resend Inboxes 而删除或替换原有 Catch-all 收件能力。

新增 Resend Inboxes 作为可选邮件管理模块。

### 2. 功能职责

- 普通发件：继续使用 Emails API。
- 批量发送：继续使用 Batch API。
- 通用收件：继续使用 Receiving API。
- 独立 Inbox：通过 Resend Inboxes API 管理。
- Inbox 会话：优先使用 Resend Threads API。
- Inbox 回复：使用对应的 Thread Reply API。
- 本地邮件管理：SQLite 继续保存索引、缓存和用户设置。

### 3. 免费套餐约束

必须支持套餐能力配置，不得将 Inbox 数量写死为无限。

当前 Free 套餐最多支持 3 个 Inbox。应用应显示已使用数量及剩余数量，并在创建前检查限制。

套餐限制不得仅依靠本地猜测，应允许管理员更新配置，并在服务端拒绝创建时正确处理。

### 4. 域名可替换性

当前测试域名为 `ml.mlpoclose.asia`。

必须将域名、Resend Domain ID、Inbox 地址与本地邮件记录解耦，不得硬编码当前测试域名。

未来更换域名时，应支持新增域名、重新验证、创建新 Inbox，以及必要的数据迁移。

不得假设已有 Inbox 可以直接修改绑定域名或邮箱地址。

### 5. 开发优先级

- 第一阶段：完成原 V1 工程骨架与安全架构。
- 第二阶段：完成 Domains、Emails API 和 Receiving API。
- 第三阶段：完成本地邮件客户端。
- 第四阶段（V1 不执行）：增加 Resend Inboxes 可选适配层——已推迟，见 `docs/adr/0001-no-resend-inboxes.md`。
- 第五阶段：完成批量发送、Agent 工具及稳定性测试。

### 6. 待验证事项

必须实测：

- Inboxes 与普通 Receiving API 在同一域名下的收件行为。
- Catch-all 地址与已注册 Inbox 地址的路由关系。
- Inboxes 的创建、读取、回复、删除和迁移行为。
- 当前 SDK 对 Inbox API 的实际支持。
- Free 套餐下 Inbox 数量限制和收件额度。

不得在未验证之前假设同一地址可以由两种收件机制同时管理。