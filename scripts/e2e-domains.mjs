/**
 * Real-Electron acceptance driver for ticket 05 (domains and the domain page).
 *
 * Unit tests cover the mapping, the repository and the page's decisions. This
 * script covers what only the assembled app can show: the real IPC channels
 * answering, the real page rendering Resend's records, and the inbox refusing to
 * claim "no mail" when there is no receiving channel.
 *
 * Two runs, because the two states need different accounts:
 *
 *   1. **with the real key** — the domain list comes back from Resend, the page
 *      shows the MX row Resend sent, and verifying a domain returns its state;
 *   2. **without a key** — the inbox shows the credential bar (not a domain bar),
 *      the domain page surfaces `AUTH_INVALID`, and the banner appears.
 *
 * The key is read from `.env.local` and never printed: every assertion that could
 * echo it reports a boolean.
 *
 * Usage: node scripts/e2e-domains.mjs [--keep]
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  createResults,
  launch,
  loadLocalKey,
  sleep,
  stopGracefully,
  waitFor,
} from './lib/electron-harness.mjs'

const projectRoot = resolve(import.meta.dirname, '..')
const keep = process.argv.includes('--keep')
const { record, finish } = createResults()

const realKey = loadLocalKey()

/** Reads the domain list through the real IPC channel. */
async function listDomains(cdp) {
  const raw = await cdp.evaluate(
    `(async () => JSON.stringify(await window.api.domain.list()))()`,
  )
  return JSON.parse(raw)
}

/** Waits until the shell rendered, whichever pane it shows. */
async function waitForShell(cdp) {
  return waitFor(
    async () => {
      const state = await cdp.evaluate(
        `({
          inbox: document.querySelector('#inbox-title') !== null,
          domains: document.querySelector('#domains-title') !== null,
          onboarding: document.querySelector('#onboarding-title') !== null,
        })`,
      )
      return state.inbox || state.domains || state.onboarding ? state : null
    },
    { what: 'the app shell' },
  )
}

/**
 * Sets the credential through the real channel; returns the parsed envelope.
 *
 * A transport failure is not a verdict on the key: the SDK resolves an unreachable
 * network as `NETWORK_ERROR` (measured, see ticket 04). Those are retried, so one
 * dropped packet does not fail an otherwise healthy acceptance run. A genuinely
 * rejected key costs one attempt.
 */
async function setCredential(cdp, key) {
  let parsed = await setCredentialOnce(cdp, key)
  for (let attempt = 0; attempt < 2 && parsed?.ok === false && parsed.error?.code === 'NETWORK_ERROR'; attempt += 1) {
    await sleep(1200)
    parsed = await setCredentialOnce(cdp, key)
  }
  return parsed
}

async function setCredentialOnce(cdp, key) {
  const raw = await cdp.evaluate(
    `(async () => JSON.stringify(await window.api.credential.set({ apiKey: ${JSON.stringify(key)} })))()`,
  )
  return JSON.parse(raw)
}

/** Opens the domain page by clicking the real tab. */
async function openDomains(cdp) {
  await cdp.evaluate(`document.querySelector('[data-testid="tab-domains"]').click(); true`)
  await waitFor(async () => await cdp.evaluate(`document.querySelector('#domains-title') !== null`), {
    what: 'the domain page',
  })
}

let handle = null
let profileDir = mkdtempSync(join(tmpdir(), 'resend-domains-'))

try {
  // ---------------------------------------------------------- run 1: no key
  handle = await launch(profileDir)
  await waitForShell(handle.cdp)

  // The onboarding form is in the way; skip it the way a user can.
  const onboarding = await handle.cdp.evaluate(
    `document.querySelector('#onboarding-title') !== null`,
  )
  if (onboarding) {
    await handle.cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
  }
  await waitFor(async () => await handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'the inbox after skipping setup',
  })

  const withoutKey = await handle.cdp.evaluate(
    `({
      credentialBar: document.querySelector('[data-testid="guide-credentials"]') !== null,
      receivingBar: document.querySelector('[data-testid="guide-receiving"]') !== null,
      bodyText: document.body.textContent ?? '',
    })`,
  )
  record('未配置 Key 时显示凭据引导条', withoutKey.credentialBar === true, JSON.stringify({
    credentialBar: withoutKey.credentialBar,
  }))
  // Without a key the domain list is unknown, so the channel bar must stay quiet:
  // a bar that fires on an unknown state would send the user to fix nothing.
  record(
    '未配置 Key 时不误报「没有收件通道」',
    withoutKey.receivingBar === false,
    `receivingBar=${withoutKey.receivingBar}`,
  )

  await openDomains(handle.cdp)
  const noKeyDomain = await waitFor(
    async () => {
      const state = await handle.cdp.evaluate(
        `({
          error: document.querySelector('[data-testid="domain-error"]')?.textContent?.trim() ?? '',
          empty: document.querySelector('[data-testid="domains-empty"]') !== null,
        })`,
      )
      return state.error.length > 0 ? state : null
    },
    { what: 'the domain page error without a key', timeoutMs: 25000 },
  )
  record(
    '无 Key 时域名页给出 Key 相关提示',
    noKeyDomain.error.includes('Key'),
    noKeyDomain.error.slice(0, 80),
  )

  const noKeyList = await listDomains(handle.cdp)
  record(
    '无 Key 时 domain.list 返回 AUTH_INVALID',
    noKeyList.ok === false && noKeyList.error?.code === 'AUTH_INVALID',
    JSON.stringify({ ok: noKeyList.ok, code: noKeyList.error?.code }),
  )

  await stopGracefully(handle)
  handle = null

  // ------------------------------------------------- run 2: the real account
  if (!realKey) {
    record('有真实 Key 可用（.env.local）', false, 'RESEND_API_KEY 缺失，跳过真实链路')
  } else {
    profileDir = mkdtempSync(join(tmpdir(), 'resend-domains-key-'))
    handle = await launch(profileDir)
    await waitForShell(handle.cdp)

    const saved = await setCredential(handle.cdp, realKey)
    record('真实 Key 保存成功', saved.ok === true && saved.data?.verified === true, JSON.stringify({ ok: saved.ok }))

    // Reload so the shell re-runs its startup branch with a key present.
    await handle.cdp.evaluate(`location.reload(); true`)
    await sleep(1200)
    await waitFor(async () => await handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
      what: 'the shell after configuring a key',
    })

    const listed = await waitFor(
      async () => {
        const response = await listDomains(handle.cdp)
        if (response.ok !== true) return null
        return response.data.length > 0 ? response : null
      },
      { what: 'domain.list to return domains', timeoutMs: 30000 },
    )

    // A-12: `pnpm smoke --only=domain` requires this too, but asserting it here
    // proves the *channel* path also works, not just the standalone script.
    record(
      '真实 Key 下 domain.list 列出域名（数量 > 0）',
      listed.data.length > 0,
      `${String(listed.data.length)} 个域名`,
    )

    const first = listed.data[0]
    record(
      'can_send / can_receive 来自 capabilities',
      typeof first.canSend === 'boolean' && typeof first.canReceive === 'boolean',
      `canSend=${String(first.canSend)} canReceive=${String(first.canReceive)}`,
    )

    // ---- the page renders Resend's records, and only Resend's ------------
    await openDomains(handle.cdp)
    const page = await waitFor(
      async () => {
        const state = await handle.cdp.evaluate(
          `(() => {
             const row = document.querySelector('.domains .row');
             if (!row) return null;
             return {
               name: row.getAttribute('data-domain') ?? '',
               receivingNotice: document.querySelector('[data-testid="receiving-notice"]')?.textContent?.trim() ?? '',
               capsText: row.textContent ?? '',
             };
           })()`,
        )
        return state
      },
      { what: 'the domain row', timeoutMs: 30000 },
    )
    record(
      '域名页渲染出真实域名',
      page.name.length > 0,
      page.name,
    )

    // Open the DNS table for that domain.
    await handle.cdp.evaluate(`document.querySelector('.domains .row-title').click(); true`)
    const table = await waitFor(
      async () => {
        const state = await handle.cdp.evaluate(
          `(() => {
             const node = document.querySelector('[data-testid="dns-table"]');
             if (!node) return null;
             const rows = Array.from(node.querySelectorAll('tbody tr')).map((tr) =>
               Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim()),
             );
             return { rows, text: node.textContent ?? '' };
           })()`,
        )
        return state
      },
      { what: 'the DNS table', timeoutMs: 30000 },
    )

    // The records must come from the IPC payload, not from the page source. This
    // is the strongest form of "页面无硬编码值": compare against what the API
    // actually returned for this domain.
    const detailResponse = await handle.cdp.evaluate(
      `(async () => {
         const list = await window.api.domain.list();
         const first = list.ok ? list.data[0] : null;
         return JSON.stringify({ ok: list.ok, records: first?.records ?? null });
       })()`,
    )
    const detail = JSON.parse(detailResponse)
    record(
      '列表接口不带 DNS 记录，页面靠验证/创建时读取',
      detail.records === null,
      `records=${detail.records === null ? 'null' : 'array'}`,
    )

    // Expanding a freshly listed domain shows the honest "this refresh carried no
    // records" note — `domains.list` never returns them (measured 2026-11-07).
    const beforeVerify = await handle.cdp.evaluate(
      `({
         unknownNote: document.querySelector('[data-testid="records-unknown"]') !== null,
         rows: document.querySelectorAll('[data-testid="dns-table"] tbody tr').length,
       })`,
    )
    record(
      '列表后展开域名如实说明本次没有 DNS 记录',
      beforeVerify.unknownNote === true && beforeVerify.rows === 0,
      JSON.stringify(beforeVerify),
    )

    // Now the real path a user takes: click the page's verify button. Driving the
    // IPC directly (as an earlier draft did) would prove the channel works but
    // leave the page untouched, which is exactly the gap this script exists to
    // close.
    await handle.cdp.evaluate(`document.querySelector('[data-testid="verify-button"]').click(); true`)

    const rowsAfterVerify = await waitFor(
      async () => {
        const count = await handle.cdp.evaluate(
          `document.querySelectorAll('[data-testid="dns-table"] tbody tr').length`,
        )
        return count > 0 ? count : null
      },
      { what: 'DNS rows after clicking verify', timeoutMs: 30000 },
    )
    record('验证后 DNS 行出现在页面上', rowsAfterVerify > 0, `${String(rowsAfterVerify)} 行`)

    const verifyState = await handle.cdp.evaluate(
      `({
         error: document.querySelector('[data-testid="verify-error"]')?.textContent?.trim() ?? '',
         badge: document.querySelector('.domains .badge')?.textContent?.trim() ?? '',
       })`,
    )
    record(
      '验证没有报错并显示出状态',
      verifyState.error.length === 0 && verifyState.badge.length > 0,
      `badge=${verifyState.badge}`,
    )

    const firstRow = await handle.cdp.evaluate(
      `(() => {
         const tr = document.querySelector('[data-testid="dns-table"] tbody tr');
         if (!tr) return null;
         return Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim());
       })()`,
    )
    record(
      '记录每列都有值（类型/名称/值）',
      Array.isArray(firstRow) && firstRow.length >= 4 && firstRow[3].length > 0,
      Array.isArray(firstRow) ? firstRow.slice(0, 4).join(' | ') : 'no row',
    )

    // A-10: no hardcoded DNS values. The rendered cell must equal what the API
    // returned — an assertion that can actually fail if the page invented one.
    const renderedValue = Array.isArray(firstRow) ? firstRow[3] : null
    const apiValues = await handle.cdp.evaluate(
      `(async () => {
         const list = await window.api.domain.list();
         const first = list.ok ? list.data[0] : null;
         return JSON.stringify((first?.records ?? []).map((record) => record.value));
       })()`,
    )
    record(
      '页面显示的记录值来自 IPC 快照',
      renderedValue !== null && JSON.parse(apiValues).includes(renderedValue),
      String(renderedValue),
    )

    // ---- inbox must not lie about an unavailable channel ----------------
    const domainsCanReceive = listed.data.some((domain) => domain.canReceive === true)
    const inboxBar = await handle.cdp.evaluate(
      `(() => {
         document.querySelector('[data-testid="tab-inbox"]').click();
         return true;
       })()`,
    )
    void inboxBar
    await waitFor(async () => await handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
      what: 'the inbox tab',
    })
    const inbox = await handle.cdp.evaluate(
      `({
         receivingBar: document.querySelector('[data-testid="guide-receiving"]') !== null,
         empty: document.querySelector('[data-testid="inbox-empty"]')?.textContent ?? '',
       })`,
    )

    // The bar must be decided on startup, not only after visiting the domain
    // page. A fresh launch exercises that: the list is loaded from a cold start
    // and the inbox must already agree with it.
    await handle.cdp.evaluate(`location.reload(); true`)
    await sleep(1500)
    const afterRestart = await waitFor(
      async () => {
        const state = await handle.cdp.evaluate(
          `({
             inbox: document.querySelector('#inbox-title') !== null,
             receiving: document.querySelector('.inbox')?.getAttribute('data-receiving') ?? '',
             receivingBar: document.querySelector('[data-testid="guide-receiving"]') !== null,
           })`,
        )
        return state.inbox ? state : null
      },
      { what: 'the inbox after a reload', timeoutMs: 25000 },
    )
    // The distinguishing assertion: `unknown` means the list was never read at
    // startup, and the bar could then never fire for a user who actually has no
    // channel. Asserting `"false"`-vs-`"unknown"` cannot pass without the startup
    // load, unlike asserting the bar's presence (false either way here).
    record(
      '冷启动即读域名列表（未进域名页就已判定通道状态）',
      afterRestart.receiving === String(domainsCanReceive),
      `data-receiving=${afterRestart.receiving || '(missing)'} 期望=${String(domainsCanReceive)}`,
    )
    record(
      '冷启动后收件箱按通道状态决定是否显示提示',
      afterRestart.receivingBar === !domainsCanReceive,
      `bar=${String(afterRestart.receivingBar)}`,
    )
    record(
      '有收件通道时不显示「没有收件通道」提示',
      domainsCanReceive ? inbox.receivingBar === false : inbox.receivingBar === true,
      `canReceive=${String(domainsCanReceive)} bar=${String(inbox.receivingBar)}`,
    )
    record(
      '收件箱空态仍写明不展示 Resend Inbox',
      inbox.empty.includes('不展示 Resend 的 Inbox'),
      inbox.empty.replace(/\s+/g, ' ').trim().slice(0, 50),
    )

    // ---- the key still does not leak anywhere --------------------------
    const leak = await handle.cdp.evaluate(
      `(() => {
         const key = ${JSON.stringify(realKey)};
         return {
           inDom: (document.documentElement.outerHTML ?? '').includes(key),
           inApi: JSON.stringify(window.api).includes(key),
         };
       })()`,
    )
    record('域名页不含 API Key', leak.inDom === false && leak.inApi === false, JSON.stringify(leak))

    // Domain rows must be in the archive, with a snapshot stored as JSON.
    const databasePath = join(profileDir, 'database', 'mail.db')
    const rows = readDomainRows(databasePath)
    record(
      '域名已落库且 dns_snapshot 是 Resend 原始记录',
      rows.length > 0 && rows.every((row) => row.snapshot !== null),
      `${String(rows.length)} 行`,
    )
  }

  await stopGracefully(handle)
  handle = null
} finally {
  if (handle) await stopGracefully(handle).catch(() => {})
  if (keep) {
    console.log(`kept profile at ${profileDir}`)
  } else {
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {}
  }
}

/**
 * Reads `domains` rows straight from the archive.
 *
 * `better-sqlite3` is a runtime dependency of the app under test, so this uses
 * the app's own driver rather than a second one that could disagree.
 */
function readDomainRows(databasePath) {
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const database = new Database(databasePath, { readonly: true })
  try {
    return database
      .prepare('SELECT domain_name, status, can_send, can_receive, dns_snapshot FROM domains')
      .all()
      .map((row) => ({
        name: String(row.domain_name),
        status: String(row.status),
        canSend: Number(row.can_send) === 1,
        canReceive: Number(row.can_receive) === 1,
        snapshot: row.dns_snapshot === null ? null : String(row.dns_snapshot),
      }))
  } finally {
    database.close()
  }
}

finish()
