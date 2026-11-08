# 域名记录形状实测（A-09 前置）

- SDK：`resend@6.37.0`（`package.json` 精确锁定）
- Node：v24.14.0
- 实测日期：2026-11-07（§1–§3）、2026-11-08（§4）
- 账户域：`ml.mlpoclose.asia`（区域 `ap-northeast-1`），下称「本账户」
- 走真实 `api.resend.com`，用 `.env.local` 中的 Key（不落盘、不打印）
- 脚本（可直接复跑；下方各节引文为节选，脚本实际还会打印域名 id、逐条记录与
  `cleaned up` 行）：
  - `pnpm exec tsx spikes/domain-capability-shape.ts` → §1
  - `pnpm exec tsx spikes/domain-receiving-create.ts` → §2
  - `pnpm exec tsx spikes/check-domains.ts` → §3
  - `pnpm exec tsx spikes/domain-receiving-toggle.ts` → §4
  - `pnpm exec tsx spikes/domain-error-shapes.ts` → §5
  - `pnpm exec tsx spikes/domain-name-validation.ts` → §6
  - `pnpm exec tsx spikes/domain-key-error-shape.ts` → §7

除 §7 的脚本（只用假 Key、不建域）外，每个脚本都会自建一个随机子域并在 `finally`
中删掉，因此可重复运行且不污染账户。
DNS 记录值是公开数据，故原文打印；Key 始终留在 `process.env`。

---

## 1. `receiving` 未开启时，Resend 不返回 Receiving MX

建一个 `capabilities.receiving = 'disabled'` 的域，`domains.create` 与 `domains.get`
都只返回 4 条记录。实测输出（`domain-capability-shape.ts`）：

```text
created probe-83823873.mlpoclose.asia
status=not_started region=us-east-1
capabilities sending=enabled receiving=disabled

records on create response: 4
  - DKIM type=TXT status=not_started name=resend._domainkey.probe-83823873
  - SPF type=MX status=not_started name=send.probe-83823873
  - SPF type=TXT status=not_started name=send.probe-83823873
  - SPF type=CNAME status=not_started name=rsend.probe-83823873
records from domains.get: 4
records with record='Receiving' while receiving is disabled: 0
records with type='MX' (SPF included): 1
```

**陷阱：** SPF 记录**也是** `type: 'MX'`。所以「按 `type === 'MX'` 找收件记录」是错的，
上面的输出同时打印两种计数就是为了让这个陷阱可见（`Receiving` 计数 0，`type: 'MX'` 计数 1）。
判定必须用 `record === 'Receiving'`。

**对 A-10 的后果：** `capabilities.receiving = 'disabled'` 时 Resend 根本没生成这条记录，
应用无从得知主机名。页面只能说明「开启 Receiving 后记录才会出现」，并把开关注明在 Resend 侧；
**不得**编造 MX 值，也不得把空列表说成「暂无来信」。

## 2. 建域时直接要 Receiving，MX 立刻出现在创建响应里

建一个 `capabilities = { sending: 'enabled', receiving: 'enabled' }` 的域，实测输出
（`domain-receiving-create.ts`）：

```text
created probe-rx-d3472476.mlpoclose.asia
capabilities sending=enabled receiving=enabled status=not_started

create response: 5 records
  - record=DKIM type=TXT status=not_started
  - record=SPF type=MX status=not_started priority=10
    value=feedback-smtp.us-east-1.amazonses.com
  - record=SPF type=TXT status=not_started
  - record=SPF type=CNAME status=not_started
  - record=Receiving type=MX status=not_started priority=10
    name=probe-rx-d3472476
    value=receive.forge.rmta.net

domains.get: 5 records
Receiving records: 1
```

**对 A-09 的后果：** `createDomain` 固定请求 `sending` + `receiving` 双开启（本应用靠
Catch-all 收信），并在建域按钮旁写明。这样新建的域马上就有完整 DNS 清单。

## 3. `domains.list` 不返回 DNS 记录

`Domain` 类型没有 `records` 字段（只有 `domains.create` / `domains.get` 返回
`DomainRecords[]`）。`check-domains.ts` 对真实账户的列表输出也印证了这一点：
列表项只有 `id/name/status/created_at/region/capabilities`。

**对仓储的后果：** provider 用 `records: null` 表示「这次没取记录」，`[]` 表示「服务端确实
没有记录」。`dns_snapshot` 只在 `records !== null` 时覆盖，否则保留旧快照——否则每次列表
刷新都会清空用户正在复制的 DNS 表。

## 4. 把 Receiving 关掉，MX 会消失（不是「建时没有、之后才有」）

`domain-receiving-toggle.ts` 对同一个域走「关 → 开 → 再关」：

```text
after create (receiving disabled)
  status=not_started records=4 Receiving=0

after enabling receiving
  status=pending records=5 Receiving=1
  - name=probe-toggle-2f2d3569 value=receive.forge.rmta.net priority=10 status=pending

after disabling receiving again
  status=pending records=4 Receiving=0

VERDICT: the Receiving MX disappears when disabled — the page cannot print a host.
```

**后果：** 这不是「新域还没生成」的时序问题，而是能力开关的直接后果。所以 §1 的文案
对**任何** `canReceive === false` 的域都成立，包括曾经配好过、后来被关掉的域。

## 5. 错误形状（映射表的依据）

`domain-error-shapes.ts` 实测输出：

```text
domains.get(bogus): statusCode=404 name=not_found
  message: Domain not found
domains.verify(bogus): statusCode=404 name=not_found
  message: Domain not found
domains.create(duplicate): statusCode=403 name=validation_error
  message: The probe-err-….mlpoclose.asia domain has been registered already.
domains.verify(no records): OK (no error)
  status after verify: pending
    DKIM TXT status=pending
    SPF MX status=pending
    SPF TXT status=pending
    SPF CNAME status=not_started
```

两点结论：

- **验证未通过不是错误。** `domains.verify` 在没有 DNS 记录时返回 200，域名状态变
  `pending`。所以「still pending」必须按成功处理。
- 域名重名是 **403 `validation_error`**，不是 409，也不是 4xx 里别的名字。

## 6. 域名名输入校验的原始响应

`domain-name-validation.ts` 实测输出：

```text
"not a domain": statusCode=422 name=validation_error
  message: The domain "not a domain" is invalid. Please try again.
"no-tld": statusCode=422 name=validation_error
  message: The domain "no-tld" is invalid. Please try again.
"https://example.com/path": statusCode=422 name=validation_error
  message: The domain "https://example.com/path" is invalid. Please try again.
"UPPER.Example.COM": statusCode=422 name=validation_error
  message: This domain has been registered already.
```

最后一条值得单独记：**大小写不敏感**，`UPPER.Example.COM` 被当成已存在的
`upper.example.com`。所以 `normaliseDomainName` 在发请求前就小写化，否则用户会收到
「已注册」这个错误原因（对他而言毫无意义）。

## 7. 无效 Key 也是 `validation_error`

2026-11-08 跑 `pnpm smoke` 的负向对照时发现，随手记下；随后补了可复跑脚本
`spikes/domain-key-error-shape.ts`（用假 Key，不创建任何东西）。它的输出：

```text
list   {"statusCode":400,"message":"API key is invalid","name":"validation_error"}
get    {"statusCode":400,"message":"API key is invalid","name":"validation_error"}
verify {"statusCode":400,"message":"API key is invalid","name":"validation_error"}
```

（原记录只有结论、没有脚本；评审指出这不是可复跑的实测，故补了上面这个脚本，
输出逐字与本节一致。）

**这是映射表的关键分歧点。** 三个失败（无效 Key / 域名重名 / 域名格式）共享
`name: 'validation_error'`，只有状态码不同：

| 状态码 | 含义 | 映射 |
|---|---|---|
| 400 | 凭据无效 | `AUTH_INVALID`（触发凭据横幅） |
| 403 | 域名重名 | `INVALID_ARGUMENT`（表单内联展示 Resend 原文） |
| 422 | 域名格式非法 | `INVALID_ARGUMENT` |

只看 `name` 会把「Key 被撤销」说成「你的域名写错了」。`mapDomainFailure` 因此对
`validation_error` 额外判断状态码是否为 400。

## 附：清单与状态原始值

`domains.list` 一个域时的原始字段（值脱敏）：

```text
id, name, status, created_at, region, capabilities{sending,receiving}, open_tracking?, click_tracking?, tracking_subdomain?
```

域名 `status` 实测出现过：`not_started`、`pending`、`partially_verified`、`verified`、`failed`、`partially_failed`。
记录 `status` 实测出现过：`not_started`、`pending`、`verified`、`failed`、`temporary_failure`。
两类都保留原始字符串，内部枚举另行映射（见 `src/main/core/domain-status.ts`）。
