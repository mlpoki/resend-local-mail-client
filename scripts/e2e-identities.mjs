/**
 * Real-Electron acceptance driver for ticket 11 (sender identities and the page).
 *
 * ## Why this is not Playwright
 *
 * C-02's 验收 names `pnpm exec playwright test tests/e2e/identities.spec.ts`. This repo
 * has no Playwright — it is in neither `package.json` nor `node_modules` — and earlier
 * tickets (05, 09, 10) took the same substitution and recorded it. The reason it is
 * acceptable here: Playwright would drive the same renderer over CDP, which is what
 * this script does directly through `scripts/lib/electron-harness.mjs`, against the
 * **built app with a real profile** rather than a mocked shell. The assertions below
 * are the ones C-02 asks for, one per line; the substitution is the driver, not the
 * coverage. Migrating is a find-and-replace when D-07 introduces Playwright.
 *
 * ## What only the assembled app can show
 *
 * Unit tests cover the service, the repository, the four channels and the page's
 * decisions. This script covers the part where a correct rule can be attached to the
 * wrong element — and the one thing the unit tests cannot prove: **the page's From
 * control must agree with the real domain state, not with a fixture.**
 *
 * Three runs, deliberately independent:
 *
 *   1. **no credential** — the identity page is entirely local, so `identity.list`
 *      must succeed where `domain.list` fails with `AUTH_INVALID`. That contrast is
 *      the property, not an accident of a stub.
 *   2. **the real key** — create through the page's own form, edit the display name,
 *      promote a default, hit the duplicate, and read the rows back from the database.
 *   3. **the greyed path, again without a key** — C-02's "未验证域名的身份标灰且不可选为
 *      From", on a machine with no `.env.local`. It used to live inside run 2, so the
 *      checkbox was never exercised where it was cheapest to check.
 *
 * The key comes from `.env.local` and is never printed.
 *
 * Usage: node scripts/e2e-identities.mjs [--keep]
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createResults,
  launch,
  loadLocalKey,
  sleep,
  stopGracefully,
  waitFor,
} from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const { record, finish } = createResults()

const realKey = loadLocalKey()
const profiles = []

function createProfile() {
  const profile = mkdtempSync(join(tmpdir(), 'resend-identities-'))
  profiles.push(profile)
  return profile
}

/** Reads the identity list through the real IPC channel. */
async function listIdentities(cdp) {
  const raw = await cdp.evaluate(`(async () => JSON.stringify(await window.api.identity.list()))()`)
  return JSON.parse(raw)
}

async function listDomains(cdp) {
  const raw = await cdp.evaluate(`(async () => JSON.stringify(await window.api.domain.list()))()`)
  return JSON.parse(raw)
}

/** Waits until the shell rendered, whichever pane it shows. */
async function waitForShell(cdp) {
  return waitFor(
    async () => {
      const state = await cdp.evaluate(`({
        inbox: document.querySelector('#inbox-title') !== null,
        domains: document.querySelector('#domains-title') !== null,
        identities: document.querySelector('#identities-title') !== null,
        onboarding: document.querySelector('#onboarding-title') !== null,
      })`)
      return state.inbox || state.domains || state.identities || state.onboarding ? state : null
    },
    { what: 'the app shell' },
  )
}

/** Skips the onboarding form the way a user can, if it is in the way. */
async function skipOnboarding(cdp) {
  const onboarding = await cdp.evaluate(`document.querySelector('#onboarding-title') !== null`)
  if (onboarding) {
    await cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
  }
  await waitFor(async () => await cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'the inbox after skipping setup',
  })
}

/** Opens the identity page by clicking the real tab. */
async function openIdentities(cdp) {
  await cdp.evaluate(`document.querySelector('[data-testid="tab-identities"]').click(); true`)
  await waitFor(async () => await cdp.evaluate(`document.querySelector('#identities-title') !== null`), {
    what: 'the identity page',
  })
}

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

/**
 * Types into a rendered input and lets Vue see it.
 *
 * Sets the property and dispatches one `input` event: what a real keystroke ends up
 * doing, without an IME.
 */
async function typeInto(cdp, testid, value) {
  await cdp.evaluate(`(() => {
    const node = document.querySelector('[data-testid="${testid}"]');
    node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`)
  await sleep(120)
}

async function click(cdp, testid) {
  await cdp.evaluate(`document.querySelector('[data-testid="${testid}"]').click(); true`)
  await sleep(200)
}

/**
 * Clicks one button inside the row for `address`.
 *
 * Scoped because the list can hold several rows, each with its own `edit-button`:
 * a document-wide query would drive whichever row happens to be first and quietly
 * test the wrong one.
 */
async function cdpClickInRow(cdp, address, testid) {
  await cdp.evaluate(`(() => {
    const row = document.querySelector('.identities .row[data-address=${JSON.stringify(address)}]');
    const button = row?.querySelector('[data-testid="${testid}"]');
    if (!button) throw new Error('no ${testid} in the row for ' + ${JSON.stringify(address)});
    button.click();
    return true;
  })()`)
  await sleep(200)
}

let handle = null
let profileDir = createProfile()

try {
  // ---------------------------------------------------------- run 1: no key
  // The identity page is local-only. Without a key the *domain* page must fail with
  // AUTH_INVALID, and this one must not — that difference is the property.
  handle = await launch(profileDir)
  await waitForShell(handle.cdp)
  await skipOnboarding(handle.cdp)

  await openIdentities(handle.cdp)

  const noKey = await waitFor(
    async () => {
      const state = await handle.cdp.evaluate(`({
        title: document.querySelector('#identities-title') !== null,
        error: document.querySelector('[data-testid="identity-error"]')?.textContent?.trim() ?? '',
        empty: document.querySelector('[data-testid="identities-empty"]') !== null,
        bodyText: document.body.textContent ?? '',
      })`)
      return state.title ? state : null
    },
    { what: 'the identity page without a key', timeoutMs: 25000 },
  )

  record('无 Key 时发件身份页可以打开', noKey.title === true, '')

  const noKeyList = await listIdentities(handle.cdp)
  record(
    '无 Key 时 identity.list 仍然成功（身份与凭据无关）',
    noKeyList.ok === true,
    JSON.stringify({ ok: noKeyList.ok, code: noKeyList.error?.code }),
  )

  // The contrast that makes the previous line meaningful: the domain page really
  // does depend on the key, so "identity.list works" is not a tautology of a stub.
  const noKeyDomains = await listDomains(handle.cdp)
  record(
    '无 Key 时 domain.list 返回 AUTH_INVALID（对照组）',
    noKeyDomains.ok === false && noKeyDomains.error?.code === 'AUTH_INVALID',
    JSON.stringify({ ok: noKeyDomains.ok, code: noKeyDomains.error?.code }),
  )

  for (const [input, code] of [[42, 'INVALID_ARGUMENT'], ['not-an-address', 'INVALID_EMAIL']]) {
    const result = JSON.parse(
      await handle.cdp.evaluate(
        `(async () => JSON.stringify(await window.api.identity.create({ emailAddress: ${JSON.stringify(input)} })))()`,
      ),
    )
    record(`无效发件地址入参返回 ${code}`, result.ok === false && result.error?.code === code, '')
  }

  // A well-formed address under a domain this archive does not have: refused, and
  // the message has to point at the domain page rather than at the address.
  const missingDomain = JSON.parse(
    await handle.cdp.evaluate(
      `(async () => JSON.stringify(await window.api.identity.create({ emailAddress: 'hi@nowhere.invalid' })))()`,
    ),
  )
  record(
    '域名不在本地列表时拒绝并指向域名页',
    missingDomain.ok === false && (missingDomain.error?.message ?? '').includes('域名'),
    missingDomain.error?.message ?? '',
  )

  const emptyState = await handle.cdp.evaluate(
    `document.querySelector('[data-testid="identities-empty"]')?.textContent ?? ''`,
  )
  record(
    '未登记身份时给出空态',
    emptyState.includes('还没有发件身份'),
    emptyState.replace(/\s+/g, ' ').trim().slice(0, 60),
  )

  await stopGracefully(handle)
  handle = null

  // ------------------------------------------------- run 2: the real account
  if (!realKey) {
    record('有真实 Key 可用（.env.local）', false, 'RESEND_API_KEY 缺失，跳过真实链路')
  } else {
    profileDir = createProfile()
    handle = await launch(profileDir)
    await waitForShell(handle.cdp)

    const saved = await setCredential(handle.cdp, realKey)
    record('真实 Key 保存成功', saved.ok === true && saved.data?.verified === true, JSON.stringify({ ok: saved.ok }))

    // Reload so the shell's startup branch runs with a key present, and so the
    // domain mirror is populated before the identity page reads it.
    await handle.cdp.evaluate(`location.reload(); true`)
    await sleep(1500)
    await waitFor(async () => await handle.cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
      what: 'the shell after configuring a key',
    })

    const domains = await waitFor(
      async () => {
        const response = await listDomains(handle.cdp)
        return response.ok === true && response.data.length > 0 ? response : null
      },
      { what: 'domain.list to return domains', timeoutMs: 30000 },
    )
    record('真实 Key 下列出域名', domains.data.length > 0, `${String(domains.data.length)} 个域名`)

    // Pick a domain that can send; otherwise the address would be saved but
    // unusable, and the run would be testing the greyed path by accident.
    const sendable = domains.data.find((domain) => domain.canSend === true && domain.status === 'verified')
    if (!sendable) {
      record('账户里有一个可发信域名', false, '域名都不能发信，无法验证「可选为 From」')
    } else {
      const probe = `e2e-identity-${Date.now()}@${sendable.name.toLowerCase()}`

      // ---- create through the page's own form ----------------------------
      await openIdentities(handle.cdp)
      await typeInto(handle.cdp, 'identity-address', probe)
      await typeInto(handle.cdp, 'identity-name', 'E2E Sender')
      await click(handle.cdp, 'identity-create')

      const created = await waitFor(
        async () => {
          const response = await listIdentities(handle.cdp)
          if (response.ok !== true) return null
          const match = response.data.find((row) => row.emailAddress === probe)
          return match ?? null
        },
        { what: 'the created identity to appear over IPC', timeoutMs: 20000 },
      )

      record('身份经页面表单创建并落库', created.emailAddress === probe, probe)
      record(
        '可发信域名的身份被标记为可用作 From',
        created.usableForFrom === true && created.canSend === true,
        JSON.stringify({ usableForFrom: created.usableForFrom, canSend: created.canSend }),
      )

      // The rendered row must agree with the payload — a page that draws its own
      // badge could say "可用" about a row the picker refuses.
      const rendered = await waitFor(
        async () => {
          const node = await handle.cdp.evaluate(`(() => {
            const row = document.querySelector('.identities .row[data-address=${JSON.stringify(probe)}]');
            if (!row) return null;
            const select = row.querySelector('select');
            return {
              usable: row.getAttribute('data-usable'),
              selectDisabled: select === null ? null : select.disabled,
              badge: row.querySelector('.badge')?.textContent?.trim() ?? '',
            };
          })()`)
          return node
        },
        { what: 'the rendered identity row', timeoutMs: 20000 },
      )
      record(
        '页面上的 From 控件与实际可用性一致',
        rendered.usable === 'true' && rendered.selectDisabled === false,
        JSON.stringify(rendered),
      )

      // ---- edit the display name, and read the list back -----------------
      await click(handle.cdp, 'edit-button')
      await typeInto(handle.cdp, 'edit-name', 'E2E Renamed')
      await click(handle.cdp, 'edit-save')

      const renamed = await waitFor(
        async () => {
          const response = await listIdentities(handle.cdp)
          if (response.ok !== true) return null
          const match = response.data.find((row) => row.emailAddress === probe)
          return match?.displayName === 'E2E Renamed' ? match : null
        },
        { what: 'the renamed identity', timeoutMs: 20000 },
      )
      record('编辑显示名后列表即时更新', renamed.displayName === 'E2E Renamed', renamed.displayName ?? '')
      record('编辑不改地址', renamed.emailAddress === probe, renamed.emailAddress)

      // The address must not be editable on the page: no input carries it.
      //
      // Reopened first, because a successful save closes the panel — probing after
      // the save above would read an empty region and "pass" for the wrong reason.
      await cdpClickInRow(handle.cdp, probe, 'edit-button')
      const addressInputs = await waitFor(
        async () =>
          await handle.cdp.evaluate(`(() => {
            const row = document.querySelector('.identities .row[data-address=${JSON.stringify(probe)}]');
            if (!row) return null;
            const note = row.querySelector('[data-testid="edit-address"]');
            if (!note) return null;
            return { note: note.textContent ?? '', inputs: Array.from(row.querySelectorAll('input')).map((input) => input.value) };
          })()`),
        { what: 'the reopened edit panel', timeoutMs: 10000 },
      )
      record(
        '编辑面板把地址作为文字而非输入框',
        addressInputs.note.includes('不可改') && !addressInputs.inputs.includes(probe),
        JSON.stringify(addressInputs),
      )

      // ---- address change is refused with the "create new" wording -------
      const addressChange = JSON.parse(
        await handle.cdp.evaluate(
          `(async () => JSON.stringify(await window.api.identity.update({ id: ${JSON.stringify(created.id)}, emailAddress: 'other@${sendable.name}' })))()`,
        ),
      )
      record(
        'identity.update 改地址被拒绝并提示新建',
        addressChange.ok === false &&
          addressChange.error?.code === 'INVALID_ARGUMENT' &&
          (addressChange.error?.message ?? '').includes('新建'),
        addressChange.error?.message ?? '',
      )

      // ---- a second identity, then promote the first ---------------------
      const secondProbe = `e2e-identity-b-${Date.now()}@${sendable.name.toLowerCase()}`
      const second = JSON.parse(
        await handle.cdp.evaluate(
          `(async () => JSON.stringify(await window.api.identity.create({ emailAddress: ${JSON.stringify(secondProbe)}, isDefault: true })))()`,
        ),
      )
      record(
        '第二个身份可以设为默认',
        second.ok === true && second.data?.isDefault === true,
        JSON.stringify({ ok: second.ok }),
      )

      await handle.cdp.evaluate(`document.querySelector('.identities .head button').click(); true`)
      await waitFor(
        () => handle.cdp.evaluate(
          `document.querySelector('.identities .row[data-address=${JSON.stringify(secondProbe)}] [data-testid="is-default"]') !== null`,
        ),
        { what: 'the second identity to appear as default' },
      )
      await cdpClickInRow(handle.cdp, probe, 'set-default')
      await waitFor(
        () => handle.cdp.evaluate(
          `document.querySelector('.identities .row[data-address=${JSON.stringify(probe)}] [data-testid="is-default"]') !== null`,
        ),
        { what: 'the promoted identity to appear as default' },
      )
      const defaultCount = await handle.cdp.evaluate(`document.querySelectorAll('[data-testid="is-default"]').length`)
      record(
        '点设为默认后旧默认失去标记',
        defaultCount === 1,
        `${String(defaultCount)} 个默认`,
      )

      const duplicate = JSON.parse(
        await handle.cdp.evaluate(
          `(async () => JSON.stringify(await window.api.identity.create({ emailAddress: ${JSON.stringify(probe)} })))()`,
        ),
      )
      record(
        '重复地址被拒绝并点名该地址',
        duplicate.ok === false && (duplicate.error?.message ?? '').includes(probe),
        duplicate.error?.message ?? '',
      )

      // ---- the archive holds what the channels said ----------------------
      const rows = readIdentityRows(join(profileDir, 'database', 'mail.db'))
      const storedProbe = rows.find((row) => row.address === probe)
      record(
        '身份已落库且地址已归一化为小写',
        storedProbe !== undefined && storedProbe.address === storedProbe.address.toLowerCase(),
        storedProbe?.address ?? '(missing)',
      )
      record(
        '库里只有一个 is_default=1 的行',
        rows.filter((row) => row.isDefault).length === 1,
        `${String(rows.filter((row) => row.isDefault).length)} 行`,
      )

      // ---- deleting the domain cascades, and sent mail keeps its address --
      // Done directly against the archive: §5 has no domain-removal channel, and
      // the rule under test is the foreign key, not a UI path.
      const cascade = deleteDomainAndCheckCascade(join(profileDir, 'database', 'mail.db'), sendable.id, probe)
      record(
        '删除域名级联删除身份',
        cascade.identitiesGone === true,
        `remaining=${String(cascade.remaining)}`,
      )
      record(
        '已发出的 from_address 不受影响',
        cascade.outboundKept === true,
        cascade.outboundAddress ?? '(missing)',
      )
    }
  }

  await stopGracefully(handle)
  handle = null

  // ---- run 3: the greyed path, with no credential at all --------------------
  //
  // Deliberately outside the key branch. C-02's "未验证域名的身份标灰且不可选为 From"
  // must hold on a machine with no `.env.local`, and an earlier version put these
  // assertions inside the real-account branch — so the checkbox silently went
  // unexercised exactly where it was cheapest to check.
  //
  // The domain is seeded directly into the profile because the only way to get a
  // genuinely unsendable domain is to make Resend fail verification, which needs DNS
  // changes this script cannot make. The rows are the shape `domains.repo` and
  // `identities.repo` write, so the relaunched app reads them through its normal
  // queries; nothing in the app is stubbed, and no key is involved either way.
  const pendingDomainId = `e2e-pending-${Date.now()}`
  const pendingName = 'e2e-pending.invalid'
  const pendingAddress = `whoami@${pendingName}`
  profileDir = createProfile()

  // One launch to create the database and its schema, so the seed has a table to
  // write into. `openDatabase` is what a launch does first, so this is not a second
  // schema definition.
  handle = await launch(profileDir)
  await waitForShell(handle.cdp)
  await stopGracefully(handle)
  handle = null

  seedPendingDomain(join(profileDir, 'database', 'mail.db'), {
    id: pendingDomainId,
    name: pendingName,
    address: pendingAddress,
  })

  handle = await launch(profileDir)
  await waitForShell(handle.cdp)
  await skipOnboarding(handle.cdp)
  await openIdentities(handle.cdp)

  const pendingRow = await waitFor(
    async () =>
      await handle.cdp.evaluate(`(() => {
        const row = document.querySelector('.identities .row[data-address=${JSON.stringify(pendingAddress)}]');
        if (!row) return null;
        const select = row.querySelector('select');
        const notice = row.querySelector('[data-testid="unusable-notice"]');
        return {
          usable: row.getAttribute('data-usable'),
          disabled: select === null ? null : select.disabled,
          notice: notice?.textContent?.trim() ?? '',
          badge: row.querySelector('.badge')?.textContent?.trim() ?? '',
        };
      })()`),
    { what: 'the pending-domain identity row', timeoutMs: 20000 },
  )

  record(
    '未验证域名的身份被列出（不隐藏）— 无 Key',
    pendingRow.usable === 'false',
    JSON.stringify({ usable: pendingRow.usable, badge: pendingRow.badge }),
  )
  record(
    '未验证域名的身份不可选为 From — 无 Key',
    pendingRow.disabled === true,
    JSON.stringify({ disabled: pendingRow.disabled, badge: pendingRow.badge }),
  )
  // The control must also explain itself: a disabled select with no reason is the
  // exact defect the view-rule tests pin, and this is where it shows on screen.
  record(
    '标灰的理由写明是域名未验证 — 无 Key',
    pendingRow.badge === '域名未验证' && pendingRow.notice.includes('验证'),
    JSON.stringify({ badge: pendingRow.badge, notice: pendingRow.notice.slice(0, 40) }),
  )

  const pendingList = await listIdentities(handle.cdp)
  record(
    '未验证域名的身份携带 usableForFrom=false 越过 IPC — 无 Key',
    pendingList.ok === true &&
      pendingList.data.some((row) => row.emailAddress === pendingAddress && row.usableForFrom === false),
    JSON.stringify({ ok: pendingList.ok }),
  )

  // The capability is derived, not stored: flipping the domain's status in the
  // archive must change the row on the next read with no identity write.
  promoteDomainToVerified(join(profileDir, 'database', 'mail.db'), pendingDomainId)
  await handle.cdp.evaluate(`document.querySelector('.identities .head button').click(); true`)

  const nowUsable = await waitFor(
    async () =>
      await handle.cdp.evaluate(`(() => {
        const row = document.querySelector('.identities .row[data-address=${JSON.stringify(pendingAddress)}]');
        if (!row) return null;
        const select = row.querySelector('select');
        return row.getAttribute('data-usable') === 'true'
          ? { usable: 'true', disabled: select === null ? null : select.disabled }
          : null;
      })()`),
    { what: 'the row after the domain verified', timeoutMs: 20000 },
  )
  record(
    '域名验证后同一身份自动变为可用（能力是派生的，不是存的）',
    nowUsable.usable === 'true' && nowUsable.disabled === false,
    JSON.stringify(nowUsable),
  )
} finally {
  if (handle) await stopGracefully(handle).catch(() => {})
  for (const profile of profiles) {
    if (keep) {
      console.log(`kept profile at ${profile}`)
    } else {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

/**
 * Reads `sender_identities` rows straight from the archive, with their domain.
 *
 * `better-sqlite3` is the app's own driver, so this cannot disagree with the app
 * about how to open the file.
 */
function readIdentityRows(databasePath) {
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const database = new Database(databasePath, { readonly: true })
  try {
    return database
      .prepare(
        `SELECT si.id, si.email_address, si.is_default, si.display_name, d.domain_name
           FROM sender_identities AS si
           JOIN domains AS d ON d.id = si.domain_id`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        address: String(row.email_address),
        isDefault: Number(row.is_default) === 1,
        displayName: row.display_name === null ? null : String(row.display_name),
        domainName: String(row.domain_name),
      }))
  } finally {
    database.close()
  }
}

/**
 * Deletes one domain row and reports what happened to its identities and to an
 * outbound record that named one of them.
 *
 * Inserts the outbound row first so "历史不受影响" is asserted against real bytes:
 * `outbound_emails.from_address` is text, not a foreign key, and a future schema
 * change that made it one would fail here.
 */
function deleteDomainAndCheckCascade(databasePath, domainId, address) {
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const database = new Database(databasePath)
  try {
    database.pragma('foreign_keys = ON')
    const stamp = new Date().toISOString()
    const outboundId = `e2e-outbound-${Date.now()}`
    database
      .prepare(
        `INSERT INTO outbound_emails (id, from_address, subject, status, idempotency_key, created_at)
         VALUES (?, ?, ?, 'accepted', ?, ?)`,
      )
      .run(outboundId, address, 'E2E history', `send:${outboundId}`, stamp)

    database.prepare('DELETE FROM domains WHERE id = ?').run(domainId)

    const remaining = database
      .prepare('SELECT COUNT(*) AS n FROM sender_identities WHERE email_address = ?')
      .get(address).n
    const outbound = database
      .prepare('SELECT from_address FROM outbound_emails WHERE id = ?')
      .get(outboundId)

    return {
      identitiesGone: remaining === 0,
      remaining,
      outboundKept: outbound !== undefined && String(outbound.from_address) === address,
      outboundAddress: outbound === undefined ? null : String(outbound.from_address),
    }
  } finally {
    database.close()
  }
}

/**
 * Seeds a domain that can send nothing, plus one identity under it.
 *
 * Written straight into the profile between two launches, because the only way to
 * get a genuinely unsendable domain is to make Resend fail verification — which
 * needs DNS changes this script cannot make. The rows are the same shape
 * `domains.repo` and `identities.repo` write, so the relaunched app reads them
 * through its normal queries; nothing in the app is stubbed.
 */
function seedPendingDomain(databasePath, values) {
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const database = new Database(databasePath)
  try {
    database.pragma('foreign_keys = ON')
    const stamp = new Date().toISOString()
    database
      .prepare(
        `INSERT INTO domains
           (id, resend_domain_id, domain_name, purpose, can_send, can_receive,
            status, dns_snapshot, last_checked_at, created_at, updated_at)
         VALUES (?, ?, ?, 'sending', 0, 0, 'pending_dns', NULL, NULL, ?, ?)`,
      )
      .run(values.id, `rd-${values.id}`, values.name, stamp, stamp)
    database
      .prepare(
        `INSERT INTO sender_identities
           (id, domain_id, email_address, display_name, reply_to, is_default, created_at)
         VALUES (?, ?, ?, NULL, NULL, 0, ?)`,
      )
      .run(`e2e-si-${values.id}`, values.id, values.address, stamp)
  } finally {
    database.close()
  }
}

/** Makes the seeded domain verified-and-sendable, without touching its identity. */
function promoteDomainToVerified(databasePath, domainId) {
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const database = new Database(databasePath)
  try {
    database
      .prepare("UPDATE domains SET status = 'verified', can_send = 1, purpose = 'both' WHERE id = ?")
      .run(domainId)
  } finally {
    database.close()
  }
}

finish()
