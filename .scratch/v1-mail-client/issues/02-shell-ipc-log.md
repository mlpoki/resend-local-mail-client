# 02: 可启动、隔离、单实例的壳

**What to build:** 应用能启动，渲染进程没有 Node 能力，所有 IPC 只有白名单，日志里查不到凭据，第二个实例只唤起已有窗口。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `pnpm dev` 起窗并渲染占位页；`pnpm typecheck` 与 `pnpm build` 全绿
- [ ] DevTools 中 `typeof require`、`typeof process` 为 `undefined`；`contextIsolation` / `nodeIntegration` / `sandbox` 断言正确
- [ ] 表外通道调用抛错且 handler 未执行；非法入参返回 `INVALID_ARGUMENT`
- [ ] 假 `re_` Key 在日志文件里命中数为 0
- [ ] 双开：进程计数为 1，第一次的窗口被聚焦

**Spec:** A-01、A-02、A-03、A-04、A-13
