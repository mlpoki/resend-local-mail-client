# 04: 凭据与首次启动

**What to build:** 首次启动输入真实 Key 并验证，通过后进入主界面；Key 只存在主进程与 `safeStorage`，重启仍可用，日志、数据库、渲染进程都查不到。

**Blocked by:** 02、03

**Status:** done

- [x] 输入 Key 后 `credential.status` 返回 `configured: true`；重启应用后仍为 true
- [x] `strings` 扫数据库、`grep` 扫日志、DevTools 序列化 `window`，三处均无 Key
- [x] 错误 Key 返回 `AUTH_INVALID` 并给内联提示；`clear` 后回到未配置
- [x] 未配置时主界面不阻塞，收件箱顶部有引导条

**Spec:** A-07、A-11

## Comments

### 2026-11-07 实现与验收

提交：`ce13550`（实现）、评审修复提交（见下）。

**结构。** `src/main/credentials.ts` 只做一件事：把 Key 加密落盘。它不 import `electron`，`safeStorage` 以 `CredentialProtector` 注入，所以整个存储在 Node 下可单测。`src/main/resend/api-key-probe.ts` 用一次 `domains.list()` 验证 Key 并映射错误码；`sdk-probe.ts` 是唯一 `new Resend()` 的地方。`src/main/ipc/credential.ts` 实现三个通道。渲染侧 `pages/Onboarding.vue`、`components/InboxPane.vue`、`stores/credentials.ts`、`stores/runtime-alert.ts`。

**验收（真实 Electron，`pnpm e2e:credentials`，26/26）。** 用 `--user-data-dir` 起独立 profile，通过 CDP 驱动真实渲染进程：

- 首次启动出现引导页；未配置时 `credential.status` 为 `false`。
- 假 Key → `AUTH_INVALID`，不落盘，表单内联提示「Key 无效或已被撤销」。
- 真实 Key → `verified:true`，`status` 为 `true`，进入主界面。
- 正常关窗退出后**重启**：`status` 仍为 `true`，不再出现引导页。
- 三处泄漏扫描全部 0 命中：数据库目录（含 WAL/SHM，按字节扫）、日志文件、`window` 深遍历 + `JSON.stringify(window.api)` + 页面源码。
- 凭据文件是密文信封（不含明文，也不含其 base64）。
- `clear` 后：文件被删、状态回到未配置、重新出现引导页。
- 跳过引导后主界面可用，收件箱顶部有凭据引导条。
- 收件箱空态含「不展示 Resend 的 Inbox，收件只走 Catch-all」。

门禁：`pnpm typecheck`、`pnpm test`（112 个用例）、`pnpm build` 全绿。

### 两个实测发现（比代码本身更重要）

1. **必须用 async `safeStorage`，不是风格问题。** 同步 API 写出的 blob，在 `Local State`（Chromium 的 `os_crypt` 主密钥）尚未落盘时无法解密：强杀进程后再启动，`decryptString` 直接失败，凭据等于丢了。改用 `encryptStringAsync` / `decryptStringAsync` 后，`app.exit()` 场景可正常解密。`tests/main/safe-storage-adapter.test.ts` 用变异测试锁住这点（改回同步 API 会让 3 个用例失败）。

2. **Chromium 只在正常退出时持久化 `os_crypt` 主密钥。** 实测：运行期 11 秒后 `Local State` 才可能出现，`SIGKILL` 一定丢失。所以验收脚本用「关窗 → 应用自行退出」的真实重启路径，不用 `taskkill`。**这是平台行为，不是本项目的缺陷**，但用户强杀进程后可能需要重新输入 Key——这一点已记录在此，未在 UI 上做承诺（对应实现规格未决项 4：不承诺换用户/换机可恢复）。

### 评审修复（双轴）

Standards 与 Spec 两轴都指出真问题，已逐条修：

- **§7.9 审计不变量原本是违反的。** `credential.set` / `clear` 写盘却没有 `audit_logs` 行。补 `src/main/core/audit.ts`，两个通道各写一行（失败时 `result:'failed'`），且审计行只记动作、不记 Key；审计写失败不回滚凭据写入，只记 warn。
- **契约类型曾声明两处。** `CredentialStatus` / 新增 `CredentialSetResult` 收归 `src/shared/schemas/credential.ts`，主进程与渲染进程共用一份。
- **`mapProbeFailure` 把未列出的 4xx 判成 `AUTH_INVALID`。** §8 只把「无效/被撤销」算 `AUTH_INVALID`；404/422 是请求问题，改成 `UNKNOWN_ERROR`，5xx 同样不再是 `NETWORK_ERROR`（服务器故障不该让用户去查网络）。
- **`shouldReEncrypt` 被丢弃。** OS 密钥轮换后不重新封装，下次启动可能直接读不出来。改为 `decrypt` 返回 `{ plaintext, shouldReEncrypt }`，存储层在标记为真时用同一条加护路径重写；重写失败不吞掉凭据。
- **`STORAGE_ERROR` 文案与 §8 触发条件不符**：§8 写的是「磁盘写入失败 → 对话框 + 日志路径」，原文案只说「系统密钥保护不可用」。改为两种成因都覆盖并给出日志路径。
- **A-11「运行期 Key 失效显示横幅」原本缺失。** 补 `stores/runtime-alert.ts` + `components/CredentialBanner.vue`，`AUTH_INVALID` / `AUTH_PERMISSION_DENIED` 触发，成功保存后自动消除。
- **删掉不可达的死代码与猜测性导出**：`hasReceivingChannel = ref(true)` 让「去配置域名」分支永远不触发（一条永远不会亮的分支比没有更糟），已连同该分支一起删除；`credentialFingerprint()` 零调用，删除；`save()` 里被 Zod 挡住的空值分支删除。
- 测试去重：两个文件各有一份 XOR 假 protector，抽到 `tests/main/fake-protector.ts` 与 `tests/main/temporary-credential-file.ts`。
- 每条关键断言都做过变异对照：去掉明文护栏 → 3 个用例失败；先存后验 → 2 个失败；改回同步 safeStorage → 3 个失败；翻转引导条条件 → 2 个失败；故意写坏一条 E2E 断言 → 退出码 1。

### 2026-11-07 补充边界测试（第二轮）

第一轮只验了正常路径。这一轮把「本票范围内、但正常路径跑不到」的情况补测，脚本 `scripts/e2e-credentials-edge.mjs`（`pnpm e2e:credentials:edge`），与主脚本共用 `scripts/lib/electron-harness.mjs`，避免两份 launch 逻辑漂移。**31/31 通过**，合计 57/57。

| 场景 | 结果 |
|---|---|
| 强杀进程后重启 | 凭据文件仍在，但**读不出来**：`Local State` 未落盘 → 主密钥丢失。界面正常回到引导页，不白屏不崩溃 |
| 崩溃后恢复 | 重填 Key 成功 → 正常退出 → 重启后仍为已配置 |
| 凭据文件被截断/损坏 | 应用正常启动，按「未配置」处理，显示引导页可重填，重填后恢复 |
| 未配置时重启 | 回到引导页（跳过得按会话，不持久）——不是死锁，按钮仍在 |
| Console / CSP | 0 条 CSP 违规，0 条 error 级消息，表单可交互 |
| Key 轮换 | 连续 set 只留一个 `api-key.json`，无临时文件残留 |
| 日志泄漏路径 | 无效 Key 的失败路径确实写了日志（`credential.set` 有记录），但日志里既无真实 Key 也无无效 Key |
| 全 profile 字节扫描 | 除 Chromium `Local State`（DPAPI 主密钥，本身不含 API Key，已单独断言）外 0 命中 |

说明两点：

- **强杀导致凭据丢失是平台行为，不是本票缺陷。** 已用「观测」而非「规范要求」记录：断言写的是「是否仍可读」并打印结果，不去要求它必须存活——那样会假装平台给了它给不了的耐久性。恢复路径已单独验证。
- 这一轮自己先踩了两次坑并修掉：一是断言在 Vue 挂载前查 DOM（假 FAIL），二是审计断言只数行数、不验 `result` 列——变异测试（删掉失败的那行审计）证明只有加了 `result` 校验才能真正抓住回归。两个脚本也各做了一次负向对照，确认断言失败时退出码为 1。

### 已知偏差（用户已确认接受）

1. **A-11 的验收命令写的是 `pnpm exec playwright test tests/e2e/onboarding.spec.ts`**，本机没有 Playwright，也没有 `tests/e2e/`。本次用自写 CDP 脚本 `scripts/e2e-credentials.mjs`（`pnpm e2e:credentials`）覆盖同等断言，并验证过它在断言失败时退出码为 1（负向对照）。等打包阶段（D-07）统一引入 Playwright 时再迁移。
2. **「去配置域名」引导条未实现。** 该分支需要 `domain.list` 的真实通道状态，而 `domain.list` 属于 05。本次只做凭据引导条；06 的 B-13 验收里「收件通道未开启」是另一个状态，等域名页落地后接。**这一条与 ticket 第 4 项的原始措辞不完全一致**，按实际可验证状态收敛，没有留下永远不亮的分支。
3. 数据目录固定 `app.getPath('userData')`，符合已拍板 D2。

### 2026-11-07 复验与网络失败映射修复

复跑门禁：`pnpm typecheck`、`pnpm test`（113 个用例）、`pnpm build`、`pnpm e2e:credentials`（26/26）、`pnpm e2e:credentials:edge`（31/31）。

首次复跑 E2E 时假 Key 一步失败，返回的不是 `AUTH_INVALID` 而是 `UNKNOWN_ERROR: Unable to fetch data…`；同一次运行里紧接着的真实 Key 验证成功，重跑也恢复 26/26。定位到真实 SDK 的边界：**传输失败不会被 reject，而是解析为 `{ statusCode: null, name: 'application_error' }` 的错误对象**，因此 `createApiKeyProbe` 里原有的「call reject → NETWORK_ERROR」分支在真实 SDK 下走不到，断网会落到 `UNKNOWN_ERROR`，让用户去发日志而不是查网络。

修复：`mapProbeFailure` 对 `statusCode === null` 返回 `NETWORK_ERROR`（§8 的「网络错误」语义），并补 2 条断言锁住该形状；映射仍不让网络故障冒充 `AUTH_INVALID`。SDK 的外层 `catch` 连「2xx 但响应体解析失败」也吞成同一形状，二者无法区分；按主导成因（断网）映射，是本处明确接受的取舍。这也意味着网络瞬时失败时 E2E 的「假 Key → AUTH_INVALID」断言本身会失败——那是脚本假设了「请求一定到达 Resend」，不是实现回归。

### 2026-11-07 补测与三处实现缺口

按“哪些还值得测”逐项补，测试确实先抓到了实现问题，不是补一条绿灯用例：

- **验证没有超时。** §8 把「超时」归到 `NETWORK_ERROR`，但 `domains.list()` 没有边界，黑洞连接会让引导页永远停在「正在验证…」。现在 `createApiKeyProbe` 用 `AbortSignal` + `Promise.race` 双重兜底（信号取消真实请求，race 约束忽略信号的注入实现），默认 10 秒，超时映射 `NETWORK_ERROR`；`sdk-probe` 把信号透传给 SDK。
- **`credential.clear` 失败不写审计。** 原来先 `store.clear()` 再记 `ok`，删文件失败时 §7.9 要求的写操作记录一条都没有。改为失败记 `failed` 再抛，成功记 `ok`。
- **写盘失败留下密封 `.tmp`。** `renameSync` 失败（目标被占、磁盘满）时临时信封没人删，反复重试会累积。改为 catch 里先尽力 `rmSync(temporary)`，再抛原始 `STORAGE_ERROR`。
- **渲染层状态没有单测。** 补 `src/renderer/stores/credentials.test.ts`（8 条，放模块旁是因为 `tests/` 的 tsconfig 没有 DOM lib）：首次只读一次、读失败保持旧值、保存后重新读、拒绝时升起横幅且不动已存状态、成功后清横幅、clear 后归零、clear 失败保持、桥缺失不崩。
- **E2E 两条环境依赖。** 补「空 Key → 内联提示」（A-11 明确要求，原脚本没覆盖）；假 Key / 真实 Key 的直连用例在 `NETWORK_ERROR` 时重试两次，表单内联断言遇到网络文案会重提交，不再把一次断网当成断言失败。
- **测试基建坑。** `smokeLaunch` 清理探测用临时 profile 时，Windows 仍可能握着文件，`rmSync` 抛 `EPERM` 被当成「没有可用 Electron 二进制」，把整个脚本直接判 0/1。清理改为尽力而为，探测结论只由启动是否成功决定。

门禁：`pnpm typecheck`、`pnpm test`（125 个用例）、`pnpm build`、`pnpm e2e:credentials`（27/27）、`pnpm e2e:credentials:edge`（31/31）。关键断言各做一次负向对照：去掉失败审计行 → 用例失败；去掉 `.tmp` 清理 → 用例失败。
