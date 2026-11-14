# 06: 同步入库、正文、调度与补偿

**What to build:** 往任意前缀地址发一封信，30 秒内出现在本地；重复同步不产生第二行；应用自己按节奏同步，强杀重启能补齐缺口。三个间隔与两个开关可调且越界会被夹住。

**Blocked by:** 01、03、04、05

**Status:** done

- [x] 真信到达后 30 秒内入库；连续触发同步 3 次，行数不变
- [x] 单封 `get` 失败标 `sync_status='failed'`，其余继续；单页 429 按 1s/4s/16s 退避
- [x] `search_text` 优先取 text，否则 HTML 去标签；收件地址小写写入、展示用原值
- [x] `sync_state.last_success_at` 成功后更新；启动时立即跑一轮
- [x] 可见 10s（见 ADR-0005，偏离设计案 60s）/ 失焦 5min / 每日一次 full；`pollBackgroundSeconds=0` 时失焦不轮询
- [x] 强杀进程、补一封新信、重启后 30 秒内出现
- [x] 三个间隔与两个开关读 `settings.get`，越界值 clamp 后落库
- [x] 「收件通道未开启」与「已同步但暂无来信」是两种状态；离线有离线条，429 有重试倒计时

**Spec:** A-14、B-01、B-02、B-03、B-13、B-14

## Comments

### 2026-11-08 · 实施完成

**验收证据**

- `pnpm test`：453 个测试全绿（新增 128 个，覆盖 A-14 / B-01 / B-02 / B-03 / B-13 / B-14）。
- `pnpm typecheck`：`tsc` 与 `vue-tsc` 均干净。
- `node scripts/e2e-sync.mjs`：**32/32 PASS**，跑的是真实 Resend 账户（15 封真实来信）。

**真实链路实测到的关键事实**

- 首次同步 15 封，`search_text` 15/15 非空，收件地址 0 条大小写不一致，无空正文的 `complete` 行。
- 连续 `sync.run` 3 次 + 1 次 `full`：行数 15 → 15。
- clamp 落地：`pollVisibleSeconds=1 → 10`、`pollBackgroundSeconds=-1 → 0`、`7200 → 1800`；
  磁盘上的值就是夹过的值；错类型返回 `INVALID_ARGUMENT` 且不落库。
- 强杀后重启：400ms 内跑完一轮，行数不变，`sync_state` 回到 `ok`。
- 重启后 settings 仍是 10 / 60（落库生效）。

**实现期间发现并修掉的两个真问题**

1. **存完 Key 之后不立即同步**。启动那一轮在任何 Key 存在之前就跑过（拿到 `AUTH_INVALID`），
   所以新用户存完 Key 要等满一个 `pollVisibleSeconds` 才见到第一封信——这正好违反 §9 的
   「30 秒内都出现」，而且踩的是每个新用户必走的那一轮。改为 `credential.set/clear` 之后
   触发一轮（`tests/main/credential-sync-followup.test.ts` 锁住）。
2. **有邮件时仍在渲染空态**。票 05 留下的 `inbox-empty` 无条件显示，一旦库里有信它就是一句假话。
   改为按 `mailCount` 决定：0 才显示空态，否则显示「本地有 N 封」并说明列表在后续任务里接入。

**实测：到达延迟，以及为什么默认值改成 10 秒**

`scripts/measure-latency.mjs` 把「发送 → 入库」拆成两段，只有后一段归应用管：

| 配置 | Resend 投递 | 轮询 → 入库 |
| --- | --- | --- |
| 默认（10s） | 5.7 s | **25.3 s** |
| 设计案建议的 60s | 5.0 s | **74.1 s** |

60 秒默认值下 §9 的「30 秒内」在结构上不可能成立（间隔就是上界），所以默认值取范围下限
10 秒，并记进 [ADR-0005](../../docs/adr/0005-poll-default-follows-arrival-sla.md)。§5 只钉范围
（10–600），两个值都合规；用户仍可调到 600。

早期单跑「发送 → 入库」得到过 76 s、>180 s、109 s，那是把 Resend 投递时间、以及被测窗口
**失焦**（走 `pollBackgroundSeconds`=300s）一起算进去了——脚本现在同时钉住两个间隔，否则
同一个配置会量出 10 s 和 109 s 两个结果。这条经验值得记住：**测量到达延迟时，必须确认被测
窗口在前台**，否则量的是另一条路径。

注意 25 s 的余量并不宽：端到端是「间隔 + 一轮同步耗时」（每封一次 `getInbound`），归档越大
越接近上限。真要继续压，只能动验收标准或等推送通道。

**留给后续票的边界（有意不做）**

- 07：`thread_id` 现阶段取 `messageId ?? resendEmailId`（§6.1 的保守规则，落在 `mail.repo.ts` 一处），
  References 逆序归并与 `cid:` 内嵌图未做。
- 08：只写 `attachments` 元数据（`pending` + 无 `local_path`），下载/`reveal`/重试未做；
  仓储对已有行用 `DO NOTHING`，不会覆盖 08 写入的 `download_path`。
- 09：`mail.list` / 搜索 / 标记未做，所以收件箱在有信时显示计数占位而不是列表。
- 每日 full 的判定用本地日历日（`docs/v1-implementation-spec.md` §4.2 的未定项）。
