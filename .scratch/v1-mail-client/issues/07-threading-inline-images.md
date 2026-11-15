# 07: 会话归并与内嵌图片

**What to build:** 回复能落进同一会话（按 01 的实测结论选方案），正文里的 `cid:` 图片能直接显示。

**Blocked by:** 06、01

**Status:** done

- [x] 按 01 的判定选分支：References 逆序命中 → `in_reply_to` → 自身 `message_id` → `resend_email_id`
- [x] 迟到回复不回溯：原信后入库时旧行 `thread_id` 不变
- [x] `cid:` 图下载后以 `data:` URI 内联，单图 > 5MB 跳过并留标记
- [x] 远程 `http(s)` 图片不被改写，渲染期仍为占位符

**Spec:** B-04、B-05

## Comments

### 2026-11-15 · 实施完成（agent）

**验收证据**

- `pnpm test`：555 个测试全绿（新增 69 个：`tests/core/threading.test.ts` 19、`tests/core/inline-images.test.ts` 30、
  `tests/core/sync-inline-images.test.ts` 10，另在 `tests/db/mail-repo.test.ts` 加了 8 个、
  `tests/resend/sdk-inbound.test.ts` 加了 2 个线路级断言）。
- `pnpm typecheck`：`tsc` 与 `vue-tsc` 均干净。
- **真实 Key 实测**：`pnpm spike:v009` / `pnpm spike:v010`（31 封真实入站），见 `docs/spikes/V-009.md`。

**B-04 落地方式（按 V-003 的方案 A）**

`src/main/core/threading.ts` 是纯的：`resolveThread(input, lookup)` 走完四级台阶，`lookup` 由调用方注入，
所以「逆序、命中即停」这件事是在测试里**可观测**的（测试记录被问到的 id 序列），而不是靠读代码相信。

两个容易写错的点各自有测试锁住：

- **逆序命中最近的祖先**：References 是「从老到新」的完整祖先链，正序扫会把一封深层回复挂到某个远祖下。
- **台阶顺序不可交换**：References 里全是未知 id 时仍然先判定完 References 再落到 `in_reply_to`，
  测试断言了被查询的 id 顺序（`['unknown@…', 'direct-parent@…']`）。

反溯（迟到回复）落在 `mail.repo` 一处：`settleThread = existing === undefined || existing.sync_status === 'failed'`。
即**已入库的行永不改 `thread_id`**，唯一例外是 `failed` 占位行——它写入时没有 headers，那个 thread 只是猜测不是决定，
所以正文回来时允许补判。这条例外是必要的：否则一封「先失败后成功」的回复会永久留在一个假会话里。

**B-05 落地方式与三个自己改掉的判断**

- **顺序按 §6.2 走：先入库，后下载内嵌图**。第一版是「取详情时就地内联、随行一起写」，被 spec 复核指出与
  `docs/v1-scope.md` §6.2 规则 3（「`cid:` 图片在**入库事务后**下载并转 `data:` URI 存储」）相反。已改成
  `saveInbound` → 内联 → `applyInlineImages` 回写正文。这不只是洁癖：一张卡住的图会把整行的写入一起拖住，
  而反过来先入库时，正文已经可读（`cid:` 渲染为占位符），图片晚一点到不影响用户看到信。
- **同步循环改成请求 `html_format: 'cid'`**。默认是 `data_uri`（V-001 §4），那种形态下正文里的内嵌图已经是 base64，
  B-05 无事可做，而 5MB 上限也就永远管不到——大图会原样进正文。请求 `cid` 才是让上限可执行的前提。
- **跳过标记写 `skipped` 而不是 `failed`**。`failed` 是 B-06 的**可重试**状态（附件文件没下来）；内联是入库时的一次性动作，
  正文已经存了，没有任何东西会在下一分钟重试它。留在 `pending`/`failed` 只会让 B-06 永远重试一张内嵌图。
  具体原因（`too-large` / `failed`）写进 `error_message`，界面才能区分「过大」和「下载失败」。

**复核提出的四个真问题（都已修）**

1. **标记会撒谎**：某次同步因为下载失败标了 `skipped`，下次全量扫成功内联了 —— 正文里有图而行还写着 `skipped`。
   改为双向：本次成功内联的内嵌图清掉旧的 `skipped`（且**只**动内嵌图与 `skipped`，`done` 是 B-06 的）。
2. **原因不会更新**：`markAttachmentSkipped` 原来只动 `pending`，于是 `failed` 永远不会被更正成 `too-large`，
   界面会一直显示旧原因。现在允许 `pending`/`skipped` 两种情况，仍不碰 `done`/`failed`。
3. **误伤普通附件**：撤回逻辑原本遍历全部附件，会把 B-06 的普通文件附件的 `skipped` 一起清掉。现在只看 `disposition='inline'`。
4. **审计字段编造台阶**：已入库的行沿用旧 `thread_id` 时，原来会拼一个 `rule: 'message-id'` 的假解析结果。
   现在直接取列值，不再声称「解析过」。

前三条都有先红后绿的测试，并且做了负向对照（把修复退回去，对应测试确实变红）。

**安全相关（不是顺手加的，是这条链路本身的）**

- 远程/http(s) 图**不改写也不下载**：测试从两个方向断言（URL 原样保留，且 fetcher 从未被问到它）。
- `content_type` 进 `data:` URI 前按 media-type 正则收敛，否则带引号的类型可以跳出属性。
- 单图请求有 15s 上限：同步轮次是独占的（`service` 拒绝并发轮次），一张卡住的 CDN 会让整轮同步永不结束、邮件全部到不了。
- 正则替换不重扫自己的输出：用 `0xb2 0xb7`（base64 恰好是 `src=`）做对抗样本，验证注入后的属性里出现 `src="` 也不会被二次消费。

**未验证（诚实标注）**

- ~~`createInlineImageInliner` 的真实网络路径没跑过~~ → **已补测（2026-11-15）**，见 `docs/spikes/V-009.md`。
  用真 Key 在 31 封真实入站上跑 `spikes/v009-inline-images.ts`：`html_format='cid'` 确实保留 `cid:` 引用
  （`cid-src=1 / data-src=0`），附件端点换到的签名 URL 能下到字节，`data:` URI 往返无损。
  同时发现一个**会静默失效**的坑，见下面「真实数据推翻了什么」。
- 迟回复分叉**有意不提示**：「线程关系不确定」的文案不在本票范围（`v1-implementation-spec.md` §6 第 6 条列为未定），
  B-04 按 §6.1 明文「允许会话分叉」实现。
- **`failed` 占位行允许重新归并**这一条是实现判断，不是 §6.1 的原话。§6.1 只说「迟到邮件不回溯」；本票把占位行
  当作「还没定过」处理，因为它在写入时根本没有 headers。若后续认为占位行也算已定，改
  `mail.repo` 里 `settleThread` 一处即可，测试 `settles a failed placeholder on the thread it belongs to` 会同时指向那里。

**真实数据推翻了什么（重要）**

`spikes/v010-cid-matching.ts` 在同一账户上实测到：

```
body cid[0]:  len=19  classes=aaaaaa-aaaaaa-aaaaa
content_id:   len=21  classes=<aaaaaa-aaaaaa-aaaaa>
exact match=false
```

**`content_id` 带尖括号、正文 `cid:` 不带。** 这不是大小写问题，`toLowerCase` 救不了。
如果按原样比较，**每一张真实内嵌图都匹配不上**，B-05 全程静默失效且不报错——正文留着 `cid:`，
渲染层按 `img-src data:` 只会显示占位符，看起来像「这封信本来就没图」。

实现本来就用 `bareContentId`（复用 `core/threading` 的 `bareMessageId`）两侧归一化，所以代码是对的；
**错的是我的探针第一版**——它按原样比较，于是报出 `referenced=false`。已修探针，并把这个理由写进单测注释
（原来那条 test 的注释写的是「发件人写法不同」，把实测事实说成了猜测），另加了一条负向对照：
把 `bareContentId` 改回 `raw.trim()`，该测试立刻变红。

**实测暴露的一条真实限制（按 spec 保留，已钉住）**

`complete` 的行**永远不会被重新 `get`**（ADR-0003 的 `knownIds()` 连每日 full 扫也只「看」不「取」），
所以一张被跳过的内嵌图**不会再重试**——`tests/core/sync-inline-images.test.ts` 的
`does not retry a skipped image, because a complete mail is never re-fetched` 钉住了这一点（第 2 轮 CDN 已恢复，
`fetchAttempts` 仍是 1）。这符合 B-05「跳过并留标记」的字面要求，但对用户是可见限制：大图/下载失败的内嵌图
在那封信里永久是占位符。要做重试需要一条重新 `get` 的路径 + 每附件重试预算，属于后续票的决定，本票不擅自加。

**留给后续票的边界**

- 10：渲染期把剩下的 `cid:` 与远程图换成占位符；`attachments.error_message` 的 `too-large` / `failed` 是它可用的理由来源。
- 08：`skipped` 的内嵌图不进 B-06 的重试队列（状态机是 `pending/done/failed/skipped`，本票只占用 `skipped` 这一格）。
