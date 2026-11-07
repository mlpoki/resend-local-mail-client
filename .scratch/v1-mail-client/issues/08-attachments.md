# 08: 附件按需下载

**What to build:** 详情里的附件显示真实类型与大小，点下载才取；文件落在附件根目录内，过期 URL 能自愈，失败可重试。

**Blocked by:** 06、01

**Status:** ready-for-agent

- [ ] `../../evil.exe`、`CON`、超长名、同名冲突四类样本被清理或拒绝，不落盘到根目录外
- [ ] 下载成功文件位于 `attachments/<emailId>/`；`reveal` 只调 `shell.showItemInFolder`，不执行文件
- [ ] 签名 URL 过期后重取一次再失败，状态落 `failed` 并保留可重试入口
- [ ] 附件失败不阻塞邮件入库；`pending/done/failed/skipped` 四态可查

**Spec:** B-06
