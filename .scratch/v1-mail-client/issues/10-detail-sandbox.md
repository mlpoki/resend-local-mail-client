# 10: 详情页与沙箱正文

**What to build:** 点开一封邮件能读到完整内容，包括内嵌图与附件；恶意邮件不会弹窗、不会遮住主界面、不会加载远程资源。

**Blocked by:** 06、07、08

**Status:** done

- [x] 详情展示发件人、收件人、抄送、主题、时间、正文、附件列表、原始头（折叠）
- [x] `<script>alert(1)</script>`、`position:fixed` 覆盖、远程图片三封样本：无弹窗、主界面可点、图片占位
- [x] iframe 的 `sandbox` 不含 `allow-same-origin`；CSP 与 nonce 生效
- [x] 伪造不同 `source` 的 `message` 事件不改变高度；正文内链接需确认后才交给系统浏览器
- [x] 附件点击才下载，显示真实扩展名与大小

**Spec:** B-10、B-11

## Comments

### 2026-11-18 · 实施完成

**验收证据**

- `pnpm test`：**876 个测试全绿**（63 个文件；本票新增 14 个）。
- `pnpm typecheck`：`tsc` 与 `vue-tsc` 均干净。
- `node scripts/e2e-mail-detail.mjs`：**19/19 PASS**，跑的是真实 Resend 账户——四条真实入站邮件
  （`<script>alert(1)</script>`、`position:fixed` 全屏覆盖、远程图片、一封正常信）。

**五个验收项的落点**

| 票面 | 实测 |
| --- | --- |
| 详情展示八个字段 | `mail.get` 返回 `from/to/cc/bcc/subject/receivedAt/textBody/htmlBody/attachments/headers/messageId/inReplyTo/syncStatus`；原始头默认折叠 |
| 三封样本无弹窗、主界面可点、图片占位 | e2e 装 `alert/confirm/prompt` 计数器：**0 次**；`elementFromPoint` 命中返回按钮且点击确实回到列表；远程 URL 不在 `srcdoc` 里，占位是 `data:image/svg+xml` |
| sandbox 无 `allow-same-origin`、CSP 与 nonce | 读的是**活的 DOM 属性**：`sandbox="allow-scripts"`；`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-…'` |
| 伪造 `message` 不改高度 | 等高度**静止**后同源伪造 `height:3000`：`settled=160 after-forged=160` |
| 附件点击才下载、真实扩展名与大小 | 读**渲染出来的那一行**：`sample-inline-image.pngPNG · 68 B · 未下载`；点按钮后行变 `done` |

**两个负向对照（证明断言不是摆设）**

1. 删掉 `event.source !== frame.value?.contentWindow` → 伪造消息把高度改成 3000，两个单测 + e2e 同时反红。
2. 把 `sandbox` 改成 `allow-scripts allow-same-origin` → e2e 的 sandbox 项立刻反红。

两者都已恢复并重跑，仍 19/19。

**最重要的一条实测：`srcdoc` 会继承父文档的 CSP**

框架 CSP 不是唯一生效的策略——**两者取交集**，所以 frame 里的 nonce 脚本必须被两份策略同时放行。实测（真实应用壳）：

| 父文档 `script-src` | frame 内 nonce 脚本 |
| --- | --- |
| 无 CSP | 运行 |
| `'self'` | **不运行** |
| `'self' 'sha256-<bootstrap>'` | 运行 |

所以 `src/renderer/index.html` 的 `script-src` 多了 bootstrap 的 `sha256-`。它只授权那一段**不插值任何邮件内容**的固定字节，不放行主机或通配符，也不改变 §7.4 固定的框架 CSP。hash 漂移是**静默失败**（邮件照常渲染、高度不再上报、窗格塌成 0），因此 `frame-document.test.ts` 既从源码重算 hash，又回去读 `index.html` 比对——两处锁住。写进了 ADR-0002。

**第二条实测：读高度必须延后一帧**

`srcdoc` 里在 `load` 同步读 `documentElement.scrollHeight` 得到 **0**（`load`、`load+100ms` 都是 0；首个 `rAF` 才是 141/150）。同步读会让阅读窗格塌成 0，正是本票要防的失败。首次上报改由 `ResizeObserver` 触发。

**`/code-review` 两轴复核改掉的（首版 → 现版）**

硬违规两条：

1. **`INVALID_ARGUMENT` 用错**。协议被拒时抛了这个码，但 §8 把它限定为「IPC 入参未通过 Zod」，而入参早已通过 schema。改为 `UNKNOWN_ERROR`（策略拒绝 ≠ 入参畸形），并补了断言该码的单测。
2. **注释与代码相反**。`needsResync` 的注释说 `partial` 也提示，实现只有 `failed`。实现是对的（`syncBadge` 明确写 `partial` 正文完整），注释会诱导后人「修」成给每封有跳过内嵌图的信都报警。注释已改写并说明为什么。

按判读修掉的（八条）：`toSyncStatus`/下载状态在两处逐字重复 → 收进 `db/narrowing.ts`，状态清单上提 `shared/`；URL 上限写了两个 8192 且 schema 的 `max` 让 `'too-long'` 分支不可达 → 只留 `shared/schemas/link.ts` 一处；`http(s)/mailto` 正则两份 → `lib/link-scheme.ts`；`bridge()` 第五份 → `lib/bridge.ts` 并迁走全部五处；`:key` 与 `watch` 两套重建机制（watch 永远不触发）→ 只留 `:key`，连带删掉 `resetKey`/`frameVersion`；`isNavigableInThisWindow` 别名 → 删掉，导航断言移回 `window.test.ts`；`mail-detail.ts` 未使用的 `audit`/`logger` → 删掉；`position:static !important` 的注释夸大（行内 `!important` 会赢）→ 改成如实说明它挡的是「正常意外」而非沙箱。

**两处补测试**（审查指出这是「快测看不到的洞」）：新建 `vitest.config.ts` 装 `@vitejs/plugin-vue`（此前没有配置，任何 `.vue` 都无法被单测加载，这正是守卫没有快速回归的原因），补 `MailBodyFrame.test.ts` 13 条；e2e 的附件项从「读 IPC 载荷」改成「读渲染出来的行」，否则 UI 什么都不显示也能过。

**第三轮（2026-11-30）：把本票范围内的测试补完**

用户问「还有什么需要测试的吗」，逐项查实后补了这些，`pnpm test` 从 876 涨到 **894**（`MailDetail.test.ts` 18 条），e2e 仍 19/19。

1. **`MailDetail.vue` 里还有一个永不触发的 `watch`。** 和我在 `MailBodyFrame` 删掉的是同一个缺陷——`App.vue` 的 `:key="openMailId"` 会重挂载整个页面，watcher 没有触发机会。删掉，并在原处写清「如果将来去掉 key，要连测试一起加回来」。
2. **详情页此前一行单测都没有。** 新增 18 条：信封四字段、无 cc 时不渲染 cc 行、空正文、`failed`/`partial`/`complete` 三态、原始头默认折叠、纯文本正文不被当 HTML 解析、附件行四态（可下载/可 reveal/`skipped` 不给下载/`failed` 显示重试）。
3. **发现一处全套测试抓不住的回归**：把 `needsResync` 改成对 `partial` 也报警，**862 个测试全绿**——正是审查警告的「后人照着旧注释改」。补断言后能反红。
4. **发现测试工厂静默吞参数**：`attachment()` 原是零参工厂，但三处调用写成 `attachment({ downloadStatus: 'done' })`，对象被默默丢弃，于是「done 行」渲染成 `pending`、reveal 按钮永不出现，失败看起来像组件 bug。TypeScript 没抓住的原因是调用嵌在 `detail({ attachments: [...] })` 里，元素类型来自那个上下文，多出来的实参没被检查。已给工厂加参数并在注释里记下这个坑。
5. **e2e 里真正会 flake 的固定等待改成条件轮询**：`configureKey` 的 reload 后 `sleep(1500)` 改为等渲染器就绪；伪造消息后的 `sleep(500)` 改为「读到高度不再变化」。剩下 3 处 `sleep` 是退避（1200ms）和取样间隔（350/300ms），那是语义不是等待事件。
6. **e2e 的附件项改成点按钮**：从「直接调 `attachment.download` 通道」改成「点渲染出来的按钮」，这样才验的是「点附件才下载」。

**有一件事我做不到，如实说明**：原始头面板的 `@toggle` 处理器，在 jsdom 里**无法**被证明必要。我试了三版：（a）事件后立刻断言 `panel.open`，去掉处理器照样过，因为浏览器自己维护该属性；（b）等重渲染再断言，仍过——实测确认 Vue 会把 DOM 当前值当作旧值、对未变化的 `:open` 不写回，所以这个绑定从 DOM 侧打不破。最终那条测试只锁定「展开后保持展开」这个面向行为，并在注释里写清处理器的必要性不是 jsdom 能证明的，没有假装它是守卫。

**`mail.openLink` 是契约的新增，已写进文档**

§5 说「不在上表的通道一律不存在」，而 §7.6 要求正文链接确认后交系统浏览器——`shell.openExternal` 只在主进程可用，暴露 `shell` 会违反 §7.2。没有通道这条规则无法实现。已补 `docs/v1-scope.md` §5 表与 §5.1 说明；`tests/ipc/contract.test.ts` 原本改成拿 `IPC_CHANNELS` 和自己比（同义反复，失去了唯一职责），现改为**独立转写**一张表与 `IPC_CHANNELS` 双向比对。

**已知限制（诚实标注）**

- 「不加载远程资源」的证明是构造性的：占位替换发生在 `srcdoc` 之前，URL 已不在文档里。e2e 没有监听网络层去观察「确实没有请求发出」。
- `body *{position:static !important}` 挡不住邮件自己的行内 `!important`。主界面不受影响是因为 iframe 是自己的盒子，不是因为这行 CSS。
- 内嵌图被 `skipped` 的那封信，正文里那张图永久是占位符（票 07 的已知限制，本票不重新抓取）。
- 链接确认对话框（`link-dialog`）仍无测试：唯一入口是 iframe 内点击 → `postMessage` → 组件 `event.source` 校验，jsdom 没有真 iframe。要测需把对话框逻辑抽成纯函数，或加一条真 Electron e2e。属于本票范围内的欠账。
