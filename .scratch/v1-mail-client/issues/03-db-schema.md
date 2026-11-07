# 03: 数据库与基线 schema

**What to build:** 应用能在本地落库，迁移可重复执行，全文索引随插入/更新/删除同步。

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] 干净临时库连续执行两次迁移均成功，`schema_meta` 无重复行
- [ ] `sqlite_version()` ≥ 3.34 的检查生效；`journal_mode = wal`；`foreign_keys = 1`
- [ ] 按 `v1-scope.md` §4 的 DDL 原样建表，字段名无增删改
- [ ] 插入一行 `received_emails` 后 `email_fts` 可命中；UPDATE 命中新词、DELETE 后不再命中

**Spec:** A-05、A-06
