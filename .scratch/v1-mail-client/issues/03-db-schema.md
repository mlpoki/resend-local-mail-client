# 03: 数据库与基线 schema

**What to build:** 应用能在本地落库，迁移可重复执行，全文索引随插入/更新/删除同步。

**Blocked by:** 02

**Status:** done

- [x] 干净临时库连续执行两次迁移均成功，`schema_meta` 无重复行
- [x] `sqlite_version()` ≥ 3.34 的检查生效；`journal_mode = wal`；`foreign_keys = 1`
- [x] 按 `v1-scope.md` §4 的 DDL 原样建表，字段名无增删改
- [x] 插入一行 `received_emails` 后 `email_fts` 可命中；UPDATE 命中新词、DELETE 后不再命中

**Spec:** A-05、A-06

## Comments

### 2026-11-07 实现与验收

- 提交：`a3594b8`。
- 驱动：`better-sqlite3@13.0.3`。它发布 N-API 预编译产物并声明 `gypfile: false`（没有任何 install script），因此同一个二进制在 Node（ABI 137）与 Electron 45（ABI 150）下都能直接加载，不需要 electron-rebuild。`pnpm-workspace.yaml` 的 `allowBuilds` 只是清掉 pnpm 的待批准拦截，没有编译任何东西。
- 结构：`src/main/db/index.ts`（连接、pragma、版本校验）、`migrate.ts`（版本化执行器）、`migrations/0000_meta.ts`（`schema_meta` DDL）、`migrations/0001_baseline.ts`（§4 基线 DDL）、`types.ts`（避免 index↔migrate 相互 import 的类型模块）。`db/` 不 import `electron`，路径由调用方传入。
- 迁移与落库：每个迁移和它的 ledger 行在同一个事务里，失败则两者都不留；ledger 里出现本版本不认识的迁移 id 时直接抛错，避免被旧版本静默降级。
- §4 DDL 逐行比对：与规格文本完全一致，无增删改名。唯一差异是 `schema_meta` 由 `0000_meta` 建立（规格里它与其余建表语句同属一段，但 A-05 明确把 ledger 归给 `0000_meta.ts`），以及 §4 正文要求的三条 AI/AD/AU 触发器。
- 验收（独立脚本 + 单元测试各跑一遍）：`sqlite_version()` = 3.53.4、`journal_mode` = `wal`、`foreign_keys` = 1、干净临时库连跑两次迁移 ledger 完全一致且无重复行、第二次不重复应用；插入后 `email_fts` 命中、UPDATE 后旧词不再命中而新词命中、DELETE 后不再命中。
- 真实 Electron 复核：用工作区外的 `electron.exe` 副本以 ABI 150 加载同一份源码，pragma、ledger、增改删的 FTS 行为与重开幂等全部一致。
- 门禁：`pnpm typecheck`、`pnpm test`（53 个用例）、`pnpm build` 全绿；构建产物里 `better-sqlite3` 保持为运行时 `require`，没有被 bundle 进去。
- 一处测试自纠：FTS 断言最初直接 `SELECT subject FROM email_fts`。`content=` 外部内容表会从 `received_emails` 读列值，所以即使索引是旧的也会回显新值——这个断言等于没测。改成按 `rowid` 关联回 `received_emails` 取 `id`，并补了一个负面对照（`DROP TRIGGER received_emails_au` 后必须观察不到新词），确认断言真的能发现触发器缺失。
- 说明：`search_text` 的取值规则（`text_body`，否则 HTML 去标签）属于入库流程（6.2 / A-08 之后），本票只保证它被索引，不负责计算。

### 2026-11-07 评审修复（`a02d4ea`）

两条轴（Standards / Spec）评审都指向同一类问题：**有几条断言在没有实现的情况下也能通过**。逐项复现后修复：

- **DELETE 断言是空的（最严重）。** `email_fts` 是 `content=` 外部内容表，原来的 helper 把 `email_fts` join 回 `received_emails`，已删除的行因此从结果里消失——即使 `received_emails_ad` 整个删掉也照样通过。实测确认：删掉 AD 触发器后 join 形态返回 `[]`。改为直接读索引的 `rowid`，并新增负面对照（删掉 AD 触发器后必须仍能查到残留 rowid），已用变异测试验证。
- **索引/触发器名单用了 `arrayContaining`。** 新增一个索引、调换索引列顺序、漏掉 `DESC` 都能通过。改为精确集合比对，并新增 `PRAGMA index_xinfo` 断言每个索引的列与 `DESC`；三种变异逐一验证都能失败。
- **tokenizer 没被固定。** 原测试用的搜索词在 `unicode61` 下行为相同，换掉 tokenizer 仍然全绿。补了子串断言（`nvoi` / `tach`，`unicode61` 下不命中），变异为 `unicode61` 后失败。
- **FTS5 可用性只是推断。** A-05 要求「前置校验 FTS5 可用」，原来只比了 `sqlite_version()`；FTS5 是编译期开关，版本够也可能没编进去。新增 `assertFtsAvailable`：在临时表上用 trigram 实际建表并命中一次，用完即删，不留痕迹。
- 结构清理：迁移注册表从 `0001_baseline.ts` 移到 `migrations/index.ts`，后续迁移不必再改基线文件；删掉没人用的 `now` 注入与 `SCHEMA_META_DDL` 再导出；版本三元组改为具名类型；测试的临时库夹具抽到 `tests/db/temporary-database.ts` 去重；`openArchive` 的注释不再承诺调用点其实没接住的「致命抛出」。
- 未采纳的一条：Standards 轴指出本票把 A-05 与 A-06 合在一次提交里，超出 §0「一个任务 = 一次提交」的约定。已拆成三个提交（`a3594b8` 实现、`368e858` 启动失败处理、`a02d4ea` 评审修复），但功能上仍是一个不可分割的交付物——schema 与连接框架分开提交没有独立价值，故就此说明而不强行拆分。
- 复验：三处变异（tokenizer / 删 AD / 索引列）都能让测试失败；`pnpm typecheck`、`pnpm test`（57 个用例）、`pnpm build` 全绿；Electron ABI 150 下 pragma、trigram 子串、增改删与重开幂等全部一致。
