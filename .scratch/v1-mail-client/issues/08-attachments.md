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

- `pnpm test`：606 个测试全绿（新增 57 个）。
- `pnpm typecheck`：`tsc` 与 `vue-tsc` 均干净。
- `node scripts/e2e-attachments.mjs`：**16/16 PASS**，跑的是真实 Resend 账户（4 个真实附件，
  含两个 101 KB 的 PDF）。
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

