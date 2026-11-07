# 04: 凭据与首次启动

**What to build:** 首次启动输入真实 Key 并验证，通过后进入主界面；Key 只存在主进程与 `safeStorage`，重启仍可用，日志、数据库、渲染进程都查不到。

**Blocked by:** 02、03

**Status:** ready-for-agent

- [ ] 输入 Key 后 `credential.status` 返回 `configured: true`；重启应用后仍为 true
- [ ] `strings` 扫数据库、`grep` 扫日志、DevTools 序列化 `window`，三处均无 Key
- [ ] 错误 Key 返回 `AUTH_INVALID` 并给内联提示；`clear` 后回到未配置
- [ ] 未配置时主界面不阻塞，收件箱顶部有「去配置域名」引导条

**Spec:** A-07、A-11
