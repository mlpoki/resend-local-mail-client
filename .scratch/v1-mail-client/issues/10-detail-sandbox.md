# 10: 详情页与沙箱正文

**What to build:** 点开一封邮件能读到完整内容，包括内嵌图与附件；恶意邮件不会弹窗、不会遮住主界面、不会加载远程资源。

**Blocked by:** 06、07、08

**Status:** ready-for-agent

- [ ] 详情展示发件人、收件人、抄送、主题、时间、正文、附件列表、原始头（折叠）
- [ ] `<script>alert(1)</script>`、`position:fixed` 覆盖、远程图片三封样本：无弹窗、主界面可点、图片占位
- [ ] iframe 的 `sandbox` 不含 `allow-same-origin`；CSP 与 nonce 生效
- [ ] 伪造不同 `source` 的 `message` 事件不改变高度；正文内链接需确认后才交给系统浏览器
- [ ] 附件点击才下载，显示真实扩展名与大小

**Spec:** B-10、B-11
