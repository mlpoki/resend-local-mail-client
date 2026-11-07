# 09: 列表、搜索、地址筛选与标记

**What to build:** 收件箱能按地址分开看、能搜到中文词、能标已读/星标/归档；1 万封下搜索仍快。

**Blocked by:** 06、03

**Status:** ready-for-agent

- [ ] `a@` 与 `b@` 各来一封后，`address.list` 分开计数，点地址筛出全部历史
- [ ] 搜「发票」（2 字）命中；3 字以上走 FTS，1 万封 fixture 下 p95 < 200ms
- [ ] 已读 / 星标 / 归档即时生效，IPC 失败时 UI 回滚并提示 `DATABASE_ERROR`
- [ ] 列表默认不显示 `deleted_at` 非空的行；翻页不重不漏

**Spec:** B-07、B-08、B-09、B-12
