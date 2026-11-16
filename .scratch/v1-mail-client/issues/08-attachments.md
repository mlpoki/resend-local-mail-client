# 08: 附件按需下载

**What to build:** 详情里的附件显示真实类型与大小，点下载才取；文件落在附件根目录内，过期 URL 能自愈，失败可重试。

**Blocked by:** 06、01

**Status:** done

- [x] `../../evil.exe`、`CON`、超长名、同名冲突四类样本被清理或拒绝，不落盘到根目录外
- [x] 下载成功文件位于 `attachments/<emailId>/`；`reveal` 只调 `shell.showItemInFolder`，不执行文件
- [x] 签名 URL 过期后重取一次再失败，状态落 `failed` 并保留可重试入口
- [x] 附件失败不阻塞邮件入库；`pending/done/failed/skipped` 四态可查

**Spec:** B-06

## Comments

### 2026-11-15 · 实施完成

**验收证据**

- `pnpm test`：619 个测试全绿（新增 70 个）。
- `pnpm typecheck`：`tsc` 与 `vue-tsc` 均干净。
- `node scripts/e2e-attachments.mjs`：**16/16 PASS**，跑的是真实 Resend 账户（6 个真实附件，
  三个 PDF，最大 101 KB）。
- `pnpm exec tsx spikes/v011-attachment-download.ts`：**VERDICT: ok**，真实签名 URL 下载
  101043 字节 = 声明 size，落在根目录内。

**真实链路实测到的关键事实**（`docs/spikes/V-011.md`）

- `getInboundAttachment` → `download_url` 真的返回字节；`bytes === declared size` **1/1**。
- 落盘路径 `<root>/<emailId>/<resend-attachment-id>-<filename>`，根目录内 **1/1**。
- 下载后行状态 `done`、`local_path` 与返回路径一致 **1/1**；目录内文件数 = 成功数 **1 = 1**。
- 端到端：4 个附件初始全为 `pending` 且无 `local_path`；下载一个后其余仍 `pending`，
  四封邮件的 `sync_status` 全部保持 `complete`——附件确实不阻塞入库。
- 重复下载复用同一条记录，文件数 1 → 1。

**四类样本的落点**

| 样本 | 结果 |
| --- | --- |
| `../../evil.exe` | 取末段 → `evil.exe`；端到端断言 `attachments/<emailId>/ra-evil-evil.exe`，根目录外无文件 |
| `CON` / `nul` / `COM1` / `LPT9` | 加 `_` 后缀；`CON.txt` → `CON_.txt`（按 stem 判定，`CONTRACT.pdf` 不动） |
| 超长名 | 截 stem 保扩展名，上限 120 字符（NTFS 255 / MAX_PATH 260 留足前缀与 UUID 目录余量） |
| 同名冲突 | `<attachmentId>-` 前缀已区分两个行；真正的冲突是**孤儿文件**，用 ` (N)` 后缀避让，不覆盖 |

**实现期间发现并修掉的两个真问题**

1. **探测脚本的假证据**。`v011` 第一版用 `lastIndexOf('/')` 取 basename，在 Windows 上得到 `-1`，
   把整条路径当文件名报成 161 字符，并让每封都显示「清洗改动了名字」。改用 `path.basename` 后
   真实值是 62 = 36(id) + 1 + 25(原名)。教训与票 06 相同：**验收脚本本身要能被证伪**。
2. **失败路径不落 `failed`**。`fetchBytes` 抛出的传输错误最初只向上抛，不写行状态，于是 body
   读取中断或 provider 签不动 URL 时行会停在 `pending`——UI 会永远显示一个不会完成的进度态。
   改为在 `download()` 一处 catch 里统一 `markFailed`，并用负向对照验证：删掉那段会有 **4 个**测试
   变红（写临时文件失败时要清理 `.part`，也是同一轮补的）。

**有意不做（留给后续票）**

- **`reveal` 的成功路径不在 e2e 里跑**：它会 `shell.showItemInFolder` 真的弹资源管理器窗口。
  那一半由单测用注入的 shell 断言——而且单测要断言的正是「除它之外没调别的 shell 方法」。
- **链接过期后的真实状态码**仍未测（V-008 §4 同样未测）：要一条超过 1 小时的链接。重签逻辑
  在模块边界用桩断言（`refuseVersions: [1,2]`），真链路上确认的是首次签发的 URL 可用这一半。
- 10：`attachment.download` / `attachment.reveal` 通道已可用，但详情页的附件列表（真实扩展名 + 大小
  + 点击下载 + 重试按钮）是 10 的界面工作。仓储的 `listForEmail` 已经能供它读四态。

### 2026-11-15 · 双轴自查（`/code-review`）修掉的四处

`/code-review` 的两个子 agent 各跑了一遍。Spec 轴找出**三个真缺陷**，Standards 轴找出一条硬违规
（§7.9 未审计）与四组重复代码。逐条：

1. **`reveal` 拒绝了一个其实在磁盘上的文件**（Spec 轴，真缺陷）。`markFailed` 故意保留
   `local_path`（重下失败不该让已下好的文件变成孤儿），但 `reveal` 只认 `downloadStatus='done'`，
   于是行里有有效路径、`reveal` 却说「还没下载到本机」。改为按「记录的路径上有没有文件」判定。
   负向对照：把这行改回去，新测试立刻反红。
2. **超时没罩住 body 读取**（Spec 轴，真缺陷）。`withTimeout` 只包了 `fetch`，
   `arrayBuffer()` 在外面，于是 CDN 回 200 再卡住会让「下载中」永远不结束——正好是超时存在的理由。
   改为把请求与读体一起计入预算。负向对照同样验证：改回去那个测试挂 5 秒后反红。
3. **重试次数只做了 1 次，spec 要 3 次**（Spec 轴，真缺陷）。spec B-06 写「失败重试 3 次」，
   V-008 §3 写「重签一次」。两者不是冲突：V-008 回答的是「拒绝能不能是终态」（不能），
   不是「循环能跑几次」。默认改为 3 次重签（共 4 次请求），同时留 `refreshAttempts` 给需要
   严格单次语义的测试。两个边界都补了测试：三次拒绝后成功、四次全拒绝后落 `failed`。
4. **§7.9 没审计**（Standards 轴，硬违规）。§7.9 是「违反任意一条即为缺陷」，而下载写的是
   **数据库之外的文件**，正是审计该管的事。新增 `attachment.download` 审计动作，成功与失败都记
   （失败记 `result:'failed'`），`target` 只写本地行 id——不写文件名（发件人可控）也不写签名 URL
   （一小时期凭据）。负向对照：删掉那行会有 3 个测试反红。

另外按 Standards 轴删掉了两处死代码（`findMailByAttachment` / 未读取的 `now` 选项），
并把 `withTimeout`、`httpFailure`、HTTP 响应类型、`fetch` 适配器四份重复实现收进
`src/main/core/http-bytes.ts`——`inline-images.ts` 与 `attachments.ts` 原本各写一份，
连 `timer.unref?.()` 都一样，差异只在超时文案。

**仍然诚实标注的缺口**

- **`listForEmail` 目前没有生产调用方**，所以 §8 的「附件项显示重试按钮」今天还渲染不出来。
  让四态真正可查要经由 `mail.get`，而那是 10 的通道与界面工作；本票只保证**仓储层与通道层**四态可查，
  并且重试入口是同一个 `attachment.download`（不需要新通道）。不为这件事提前改 §5 的 30 条通道表。
- sync 写 `received_emails` 同样没有审计。那是票 06 留下的既有欠账，不是本票引入的；
  本票只把自己的写路径补上，没有顺手改 06 的范围。

### 2026-11-16 · 边界探测（第二轮）

第一轮的验收覆盖了「功能对不对」，没有覆盖「边界会不会静默塌掉」。这一轮专门去量边界，
找出**四个可达的失败**，每个都有「删掉修复就变红」的对照：

1. **长 root 让临时路径超过 260**。120 字符的文件名上限不认识 `userData` 有多深：典型
   `AppData\Roaming` 下完整路径 256、临时 `.part` 路径 **267**。默认 Windows 的
   `LongPathsEnabled=0`，这会直接写入失败。改为按**整条解析后路径**预算，并提前扣掉
   `.part` 后缀（17 字符）。
2. **root 深到放不下任何文件名时，仍返回了一条路径**。`Math.max(1, …)` 把预算压到 1，
   返回 279 字符的路径，写入必败且错误归因到 `STORAGE_ERROR`。现在直接拒绝并说明目录深度。
3. **孤儿文件只避让一次**。连续两个孤儿时，第二次会返回被占用的名字，`rename` 直接覆盖掉——
   这是本轮唯一**真的销毁数据**的 bug。改为循环直到找到「档案里和磁盘上都没被占」的名字。
4. 碰撞耗尽上限（`1_000`）与 `markFailed` 的布尔返回值都不可达，各补一个测试；
   后者的意义是让调用方能区分「记下了」与「行在下载过程中消失了」。

**为什么本机测不出来**：这台机器 `LongPathsEnabled=1`，而 Windows 默认是 `0`。开开关时
267 字符的路径照样写成功，所以这个问题在开发机上永远是绿的。我试过把注册表改回 0 复现，
但 `New-ItemProperty` 报 `Requested registry access is not allowed`（需管理员），
于是改成**直接量路径长度**——这个指标与环境无关，比依赖写入成败更可靠。

详细数字见 `docs/spikes/V-011.md` §2b。


