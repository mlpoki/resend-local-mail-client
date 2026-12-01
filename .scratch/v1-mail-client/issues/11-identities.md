# 11: 发件身份与页面

**What to build:** 能登记多个发件地址、改显示名与回复地址、设一个默认；地址本身不可改。

**Blocked by:** 03、05

**Status:** done

- [x] `identity.list` / `create` / `update` / `setDefault` 四个通道往返成功，非法入参返回 `INVALID_ARGUMENT`
- [x] 设默认后旧默认失去标记；`email_address` 唯一冲突有明确错误
- [x] 域名未验证时身份可保存但标灰、不可选为 From
- [x] `update` 只改 `displayName` / `replyTo`，改地址被拒绝并提示等同于新建
- [x] 删除域名时级联删除身份，已发出的 `from_address` 不受影响

**Spec:** C-01、C-02

## Comments

### 2026-11-30 实现与验收

**结构。** `src/shared/schemas/identity-types.ts` 定契约（`SenderIdentity`），
`src/shared/schemas/identity.ts` 是三条入参 schema（`identity.list` 无入参），
`src/main/db/identities.repo.ts` 是唯一知道表与 JOIN 的地方，
`src/main/core/identities.ts` 是四条通道的业务层，
`src/main/ipc/identity.ts` 只做字段转发，
`src/renderer/pages/identity-view.ts` 是页面全部判断（纯函数），
`src/renderer/stores/identities.ts` 是状态，`Identities.vue` 只做布局。
这是 ticket 05 之后的既定分层，没有为它新开一种写法。

**验收**

| 票面 | 落点 | 证据 |
|---|---|---|
| 四个通道往返 + 非法入参 | `tests/ipc/identity.test.ts` 经**真 preload**（`createApi`）打真 router | 8 条；含 stray field、空 `setDefault`、`identity.list` 带载荷 |
| 设默认后旧默认失标记 | `identity.setDefault` 返回整个列表（§5 的 `SenderIdentity[]`），store 整表替换 | 单测 2 条 + e2e「只有一个默认」+ 库内 `is_default=1` 行数 |
| `email_address` 唯一冲突 | 服务层先查（能点名地址）+ 仓储兜住 UNIQUE 竞态 | e2e 重复地址返回「这个地址已经有发件身份了：…」 |
| 未验证域名可保存但标灰、不可选 From | `usableForFrom = can_send && status==='verified'`（派生，不落库） | e2e 用真 Electron 播一个 `pending_dns` 域名，断言行仍渲染、`select.disabled=true`、徽章「域名未验证」；随后把域名改 verified、**不碰身份**，重载后同行自动变可用 |
| `update` 只改两字段 | 服务层在读写前拒绝 `emailAddress` 并给「新建」文案 | e2e 报 `INVALID_ARGUMENT` 且消息含「新建」；单测断言同载荷里的 displayName 也没写进去 |
| 删除域名级联 / 历史不受影响 | `ON DELETE CASCADE` + `outbound_emails.from_address` 是文本 | e2e 直删域名：身份 0 行、已发出的 `from_address` 原样 |

门禁：`pnpm typecheck`（tsc + vue-tsc）干净；`pnpm test` **971**（原 894，本票 +77）；
`pnpm build` 成功；`node scripts/e2e-identities.mjs` **26/26**，跑的是真实 Resend 账户。

**三处值得单独说的决定**

1. **`usableForFrom` 是派生的，不是列。** §4 的 `sender_identities` 只有七列，ticket 03
   用精确列比对钉死了它，所以 `技术设计案` §6.2 说的「本地记录 `can_send` 标志」没有地方可存。
   也不该存：能不能发信是**所属域名**的属性，`domains.can_send` 已经镜像着它；读时 JOIN
   派生，域名一刷新身份立刻跟着变，不存在「第二个写忘了更新」这种失效。这正是 e2e
   最后一条断言的场景——改域名后身份自动可用，一次身份写入都没有。
2. **`identity.update` 接受 `emailAddress` 字段，只为能拒绝它。** §5 不列这个字段，
   strict schema 也会拒，但拒的方式与拼错字段完全相同（router 的固定
   `Invalid arguments for identity.update`），而这里要说的恰好是「改地址请新建」。
   所以字段进 schema、在 handler 里转发、由服务层在**任何读写之前**拒绝并给出文案。
   这条不越界的判据是：**这个字段永远不可能成功**，代码里没有任何路径能让它改地址。
3. **地址在库里统一小写。** `email_address` 是 `UNIQUE`，SQLite 的 UNIQUE 区分大小写，
   不归一化的话 `Hello@` 与 `hello@` 是一个邮箱两行身份，而 C-05 的第一级回退
   （「地址 == 原信命中的收件地址」）就会变成看当初登记的是哪种写法。域名侧早就这么做
   （`normaliseDomainName`），理由相同。

**负向对照（确认断言真能失败，跑完都已恢复）**

- 仓储的 `clearDefaults` 去掉 `id <> ?` 条件 → 「设默认后旧默认失标记」2 条 e2e + 单测同时反红。
- 服务层去掉 `emailAddress` 的拒绝 → 「改地址被拒绝」单测反红。
- `Identities.vue` 的 `:disabled` 写死 `false` → e2e「不可选为 From」反红（这条需要先重 build，
  第一次跑时我忘了重建 `out/`，读到的是旧产物——这本身也是一条教训，见下）。
- 单独把 `usableForFrom` 改成只看 `can_send` 或只看 `status`，**e2e 都通过**：这个真实账户
  只有一个可发信域名，两种「看一半」在它上面结果相同。这条由单测
  `tests/core/identities.test.ts` 的「pending 域名 `canSend=true` 仍不可用」与
  「verified 但 `canSend=false` 不可用」两条钉住。**已知覆盖边界，如实记下**：e2e 证明的是
  「派生值真的驱动了 UI」，证明不了「规则的两个 half 都必要」。

**一处自己踩到并修掉的验证陷阱。** 第一轮 e2e 有一条「编辑面板把地址作为文字而非输入框」
失败，但不是产品缺陷：脚本在**保存成功关掉面板之后**才去读面板，读到空区域。
这正好也是「断言在错误时机通过」的同类问题——已改为先在该行重开面板，再断言。
另外为「未验证域名」加的那段需要在两次启动之间往 profile 里播种一行
`pending_dns` 域名：真实账户上唯一那域是可发信的，没有任何真 Resend 状态能造出
不可用身份。播种用的是与仓储相同的列形状，应用起来后走正常查询路径，没有桩。

**未做（不在本票范围，如实标注）**

- 没有删除身份的通道。§5 没有，级联删除是唯一路径（票面明确要求）。页面上也没有「删除」按钮。
- 身份页不显示「上次使用时间」之类统计：§4 没有可存这点的列。
- C-05（`reply.prepare` 三级回退）与 C-06（From 选择器）会复用 `usableForFrom` 与
  `selectableAsFrom`，本票只把这两个判断立起来，不在身份页做选择器。

### 2026-12-01 复验与审查

- 已核对五项验收。新增身份能匹配以混合大小写保存的域名。地址格式错误返回 `INVALID_EMAIL`，载荷结构错误返回 `INVALID_ARGUMENT`。审计以本地身份 ID 定位记录，创建失败时只记录操作及结果。
- 域名列表刷新后，身份页会重新查询可用性。未验证的发件身份可登记，页面将其标灰并说明原因，`selectableAsFrom` 会排除它。写信页的 From 选择器归第 13 票。
- `pnpm typecheck` 与 `pnpm build` 通过。全量测试通过 987 项。沿用 Electron CDP 的 `pnpm e2e:identities` 通过 28 项，覆盖真实 Resend 域名下的登记、编辑和默认切换。脚本直接断言编辑后的页面内容，并用独立无凭据资料目录验证未验证域名下的真实表单登记。
- 删除本地 SQLite 域名记录时，身份级联删除，发送记录的 `from_address` 保留。当前域名刷新会保留远端已消失的本地域名记录，因此在 Resend 控制台删除后刷新仍不会触发本地级联。
