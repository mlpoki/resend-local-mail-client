# 02: 可启动、隔离、单实例的壳

**What to build:** 应用能启动，渲染进程没有 Node 能力，所有 IPC 只有白名单，日志里查不到凭据，第二个实例只唤起已有窗口。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `pnpm dev` 起窗并渲染占位页；`pnpm typecheck` 与 `pnpm build` 全绿
- [x] DevTools 中 `typeof require`、`typeof process` 为 `undefined`；`contextIsolation` / `nodeIntegration` / `sandbox` 断言正确
- [x] 表外通道调用抛错且 handler 未执行；非法入参返回 `INVALID_ARGUMENT`
- [x] 假 `re_` Key 在日志文件里命中数为 0
- [x] 双开：进程计数为 1，第一次的窗口被聚焦

**Spec:** A-01、A-02、A-03、A-04、A-13

## Comments

### 2026-11-07 实现与验收

- 提交：`2a48f26`（壳实现）、`dd50707`（导航白名单、日志跨启动轮转、IPC 错误日志收紧）。
- `pnpm typecheck`、`pnpm test`（42 个用例，含 18 个既有 spike 用例）、`pnpm build` 全绿。
- `pnpm dev` 起窗；渲染进程诊断页显示 `typeof require = undefined`、`typeof process = undefined`、`window.api` 已加载、白名单通道 30 条。
- 通过 CDP 复核（`REMOTE_DEBUGGING_PORT`）：`requireType/processType` 均为 `undefined`，`window.api` 为 object；Console 只有 Vite 的 `[vite] connecting... / connected.`，无 CSP 违规。
- 双开：第二次启动退出码 0，主进程计数 1，日志写入 `Existing window focused: true`（`module=single-instance`）。
- `grep -rn "ipcRenderer" src/renderer` 为空；真实日志文件对 `re_` 与 `authorization` 的命中数均为 0。
- 说明：本机 DSH 会话中，位于工作区目录内的 `electron.exe` 启动即崩溃（`0xc0000003`），工作区外的同一二进制正常；验收时用 `ELECTRON_EXEC_PATH` 指向工作区外副本完成 dev 验证，代码本身无此限制。
- `NOT_IMPLEMENTED` 是骨架期内部错误码：30 条通道已在契约中，未实现 handler 的通道返回它，后续任务逐个替换。
