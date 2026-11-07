# 07: 会话归并与内嵌图片

**What to build:** 回复能落进同一会话（按 01 的实测结论选方案），正文里的 `cid:` 图片能直接显示。

**Blocked by:** 06、01

**Status:** ready-for-agent

- [ ] 按 01 的判定选分支：References 逆序命中 → `in_reply_to` → 自身 `message_id` → `resend_email_id`
- [ ] 迟到回复不回溯：原信后入库时旧行 `thread_id` 不变
- [ ] `cid:` 图下载后以 `data:` URI 内联，单图 > 5MB 跳过并留标记
- [ ] 远程 `http(s)` 图片不被改写，渲染期仍为占位符

**Spec:** B-04、B-05
