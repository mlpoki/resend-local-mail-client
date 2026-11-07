# 11: 发件身份与页面

**What to build:** 能登记多个发件地址、改显示名与回复地址、设一个默认；地址本身不可改。

**Blocked by:** 03、05

**Status:** ready-for-agent

- [ ] `identity.list` / `create` / `update` / `setDefault` 四个通道往返成功，非法入参返回 `INVALID_ARGUMENT`
- [ ] 设默认后旧默认失去标记；`email_address` 唯一冲突有明确错误
- [ ] 域名未验证时身份可保存但标灰、不可选为 From
- [ ] `update` 只改 `displayName` / `replyTo`，改地址被拒绝并提示等同于新建
- [ ] 删除域名时级联删除身份，已发出的 `from_address` 不受影响

**Spec:** C-01、C-02
