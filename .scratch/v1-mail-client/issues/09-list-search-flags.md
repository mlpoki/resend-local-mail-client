# 09: 列表、搜索、地址筛选与标记

**What to build:** 收件箱能按地址分开看、能搜到中文词、能标已读/星标/归档；1 万封下搜索仍快。

**Blocked by:** 06、03

**Status:** done

- [x] `a@` 与 `b@` 各来一封后，`address.list` 分开计数，点地址筛出全部历史
- [x] 搜「发票」（2 字）命中；3 字以上走 FTS，1 万封 fixture 下 p95 < 200ms
- [x] 已读 / 星标 / 归档即时生效，IPC 失败时 UI 回滚并提示 `DATABASE_ERROR`
- [x] 列表默认不显示 `deleted_at` 非空的行；翻页不重不漏

**Spec:** B-07、B-08、B-09、B-12

## Comments

**验收方式。** 仓库没有 Playwright，`tests/e2e/mail-list.spec.ts` 不存在；用 `scripts/e2e-mail-list.mjs`
（Node + CDP，与 `e2e-sync` / `e2e-attachments` 同一套 harness）替代。四项票面全部端到端跑通（32/32）：

- **地址分组与筛选**：`--seed` 先往 `a@` / `b@` 各发一封含「发票」的信（从 `domains.can_send`
  域名发出，收件域是另一个名字——首次尝试拿收件域当 From 直接 403）。`address.list` 分开计数，
  点 chip 后列表行数等于 chip 上的数字，再点一次清空筛选。
- **搜索**：`scripts/bench-search.ts` 造 1 万封，10 个用例（含无命中与翻页深页）p95 最高 9.14ms，
  预算 200ms。「发票」2 字走 `LIKE`，3 字以上走 `mail_fts MATCH`；两条路径各自有能失败的负向对照
  （`tests/db/search.test.ts` 用「让索引与正文表互相矛盾」的方式证明走的是哪一条）。
- **标记与回滚**：三条 flag 走真实通道；回滚用另一个连接 `BEGIN EXCLUSIVE` 制造真实
  SQLITE_BUSY，点击星标后 UI 行回滚、横幅显示 §8 的 `DATABASE_ERROR` 文案。
- **删除与翻页**：软删一行后 inbox 少一行、trash 多一行、恢复后回来；2 条/页走完 18 页，
  与一次性读全量逐项比对，0 重复 0 跳过。

**评审改掉的问题（首版 → 现版）：**

1. **chip 数字与它打开的列表对不上**：`address.list` 曾把归档信算进 count，而点 chip 用的是
   `folder: 'inbox'`（不含归档），于是一个地址显示 5、点开只有 3。现在 count 与 inbox 谓词一致；
   归档信走「归档」页 + 同一地址筛选可达。
2. **未读计数两种情况下不动**：把未读信归档出 inbox 只减 `total` 不减未读；标记回未读也从不加回。
   现在按「行是否离开本视图」「未读权重是否变化」两个问题做增量。
3. **取消归档在「归档」页不生效**：曾写死「只有 inbox 掉行」。现在由「行是否属于当前文件夹」
   统一判断，三个 flag 共用。
4. **`EXPLAIN QUERY PLAN` 断言是同义反复**：测试里把 SQL 抄了一遍，改实现不会失败。现在断言
   跑的是 `mail.query.ts` 真正 prepare 的语句（`inspectableStatements`），并加了把 tiebreak 反过来
   会看到 `TEMP B-TREE` 的负向对照。
5. **§7.9 漏审计**：flag 写入没落 `audit_logs`。现在成功写入记一行（只记 id），失败不记，
   审计插入失败降级为告警（与 `credential.*` / `domain.*` 同一套策略）。
6. **契约类型放在 `db/`**：`MailListRow` / `MailListPage` / `AddressSummary` 移到
   `src/shared/schemas/mail-types.ts`，渲染层与主进程共用，`complete|partial|failed` 只写一次。
7. **缺行用了 `INVALID_ARGUMENT`**：§8 把该码限定为 Zod 入参失败。行不存在改成 `RECEIVE_FAILED`
   （§8 文案是「内容没同步下来，可以重试」，正是这个情形）。
8. **顺手清掉**：`listMail` 的 sync/async 中间人、`markRead` 中间人、`isUnread` 的死参数、
   `FOLDER_TABS` 里对「§5 顺序」的错误声明、`SetFlagsInput` 与 `MailSetFlagsInput` 的重复。

**已知取舍。** `address.list` 返回小写地址：入库时（B-03）就已经归一化成小写，原始大小写不可
还原，§4「展示时用原始地址」在 chip 上做不到——信的 `to` 头在详情页仍保留发信人的写法。
另外 `mail.list` 在 §5 的 `{ rows, nextCursor }` 之外多返回 `total` / `unreadTotal`：列表要
说「12 封 · 3 未读」，且这两个数必须按当前筛选算，否则徽标描述的是另一个列表。

**补测（2026-11-17）发现并修掉两处：**

1. **地址筛选与 chip 分组不是同一个谓词。** chip 只按 `kind='to'` 分组（那里存的是
   `received_for`，真正的落点地址），筛选却是 `EXISTS(address = ?)` 不限 kind。于是只出现在
   cc 里的地址能筛出信，却没有任何 chip——一条到不了任何 chip 的筛选路径，等于第二个隐秘的
   查询入口。现在筛选也带 `kind='to'`。顺带发现这样反而更快（20k 上 p95 0.19ms vs 0.24ms）：
   主键 `(email_id, address, kind)` 是覆盖索引且已按 `email_id` 定位；`EXPLAIN QUERY PLAN`
   断言因此改成「走索引、不扫 recipients」，而不是钉死索引名——钉名会在更好的计划上误报。
2. **`snippetOf` 每题都要走全篇正文。** 实测 100 KB 正文下 50 行一页 65ms、1 MB 时 640ms，
   `Array.from` 在截断前先建了整篇的码点数组，等于没截。现在先用 `slice` 截出有界前缀（并在
   代理对边界上收一格），再解析；单行成本从 6.1ms 降到 0.10ms，且**与正文长度无关**。

**大正文的剩余上限（已知，未处理）。** 整页成本仍随正文增长：1 MB × 50 行时 p95 约 320ms，
其中 327ms 是 **SQLite 读列本身**（不含任何 JS），`substr(…, 1, 2000)` 也救不了（81ms，多数
花在每行定位）。真实邮件极少到这个量级，且这超出票面预算（1 万封 / p95 < 200ms 的搜索）。
若将来需要，方向是「入库时另存一列 `snippet_source`（截到 2KB）」，让列表永不读全文——那是
一次迁移，不在本票范围。

**仍未覆盖的（留给后续）：** 结果列表不支持键盘上下键遍历（`role="list"` + 按钮可 Tab，但没有
方向键）；chip 数量很多时（实测账号有 24 个）没有搜索/折叠；列表没有「全选已读」这类批量操作，
§2.1 也未要求。
