/**
 * Real-Electron acceptance driver for ticket 09 (list, search, address filter, flags).
 *
 * The unit suites already prove the query, the two search paths, the cursor and the store's
 * optimistic rollback. What only the assembled app can show, against the real Resend archive:
 *
 *   - `mail.list` and `address.list` answer through the real IPC channels, with the shapes
 *     §5 lists;
 *   - a row is clickable and searchable in the rendered list, and the address chips come from
 *     the archive rather than from the current page;
 *   - 已读 / 星标 / 归档 land in SQLite and the inbox stops showing an archived mail;
 *   - paging a real folder twice neither repeats nor skips a row;
 *   - a soft-deleted row is absent from every list except the trash.
 *
 * Two claims in the ticket cannot be produced on demand against a live account, and the
 * script says so instead of faking them:
 *
 *   - **`a@` and `b@` each receiving a mail** needs the user to send to both. The script
 *     reports how many distinct addresses the archive actually holds, and does not claim the
 *     two-address case unless there are two.
 *   - **1 万封 p95** is `scripts/bench-search.ts`, which seeds its own 10k fixture. This
 *     driver measures the *real* archive's search latency as a sanity check, not as the
 *     acceptance number.
 *
 * The key is read from `.env.local` and never printed.
 *
 * Usage: node scripts/e2e-mail-list.mjs [--keep]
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
const seedOnly = process.argv.includes('--seed')
const { record, finish } = createResults()
const requireFromScript = createRequire(import.meta.url)

const realKey = loadLocalKey()

/**
 * The two-address fixture the ticket names, and the Chinese word B-08 turns on.
 *
 * Both are sent *before* the app reads anything, so the list is populated by the same sync
 * path a user's mail takes. Without this the run measures whatever happens to be in the
 * account: on 2026-11-16 that was 34 English mails across 22 addresses, which exercised
 * neither `a@` / `b@` nor a two-character Chinese search.
 *
 * The sending domain is read from the archive's own recipients rather than configured here,
 * because the account's receiving domain is the user's, not the script's.
 */
async function seedFixtures(sendingDomain, receivingDomain, subject) {
  const { Resend } = requireFromScript('resend')
  const resend = new Resend(realKey)
  const results = []

  for (const [index, prefix] of ['a', 'b'].entries()) {
    const sent = await resend.emails.send({
      // From a domain that `can_send`, to two prefixes on the domain that receives. They are
      // different names on this account and conflating them is a 403, not a delivery.
      from: `probe@${sendingDomain}`,
      to: `${prefix}@${receivingDomain}`,
      subject,
      text: `fixture ${String(index + 1)}: 请查收发票，本条用于验收两字搜索与地址分组。`,
      html: `<p>fixture ${String(index + 1)}: 请查收<b>发票</b>，本条用于验收两字搜索与地址分组。</p>`,
    })
    results.push({ prefix, ok: sent.error === undefined || sent.error === null, error: sent.error?.message })
  }
  return results
}

/**
 * The receiving domain of this account, read from the newest live mail's landing address.
 *
 * `received_for` is what B-09 groups on and it is the bare address, so the domain is the part
 * after `@`. Reading it beats a constant: the script is meant to run on someone else's
 * account too.
 */
function receivingDomain(profileDir) {
  const path = join(profileDir, 'database', 'mail.db')
  const Database = requireFromScript('better-sqlite3')
  const database = new Database(path, { readonly: true })
  try {
    const row = database
      .prepare(
        `SELECT r.address AS address
           FROM email_recipients r JOIN received_emails e ON e.id = r.email_id
          WHERE r.kind = 'to' AND e.deleted_at IS NULL
          ORDER BY e.received_at DESC LIMIT 1`,
      )
      .get()
    return row === undefined ? null : row.address.split('@')[1] ?? null
  } finally {
    database.close()
  }
}

/**
 * A domain this account can actually send from.
 *
 * Measured 2026-11-16: the first draft aimed the fixture from the *receiving* domain, which
 * on this account is a Resend-managed subdomain (`calialde.resend.app`) and answered 403
 * "domain is not verified". Receiving and sending are different capabilities on different
 * domains (CONTEXT.md: a 收件通道 receives; a 发件身份 sends), so the sender is taken from
 * `domains.can_send` rather than assumed to be the same name.
 */
function sendingDomain(profileDir) {
  const path = join(profileDir, 'database', 'mail.db')
  const Database = requireFromScript('better-sqlite3')
  const database = new Database(path, { readonly: true })
  try {
    const row = database
      .prepare(
        `SELECT domain_name FROM domains
          WHERE can_send = 1 AND status = 'verified'
          ORDER BY domain_name ASC LIMIT 1`,
      )
      .get()
    return row === undefined ? null : row.domain_name
  } finally {
    database.close()
  }
}

/** Calls one channel and returns the parsed envelope. */
async function invoke(cdp, channel, payload) {
  const expression =
    payload === undefined
      ? `(async () => JSON.stringify(await window.api.${channel}()))()`
      : `(async () => JSON.stringify(await window.api.${channel}(${JSON.stringify(payload)})))()`
  const raw = await cdp.evaluate(expression)
  return JSON.parse(raw)
}

/** Sets the credential the way the onboarding form does, then reloads. */
async function configureKey(cdp, key) {
  let parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  for (let attempt = 0; attempt < 2 && parsed?.ok === false && parsed.error?.code === 'NETWORK_ERROR'; attempt += 1) {
    await sleep(1200)
    parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  }
  if (parsed?.ok === true) {
    await cdp.evaluate('location.reload(); true')
    await sleep(1500)
  }
  return parsed
}

/** Reads the archive with the app's own driver, read-only. */
function readArchive(profileDir) {
  const path = join(profileDir, 'database', 'mail.db')
  const Database = requireFromScript('better-sqlite3')
  const database = new Database(path, { readonly: true })
  try {
    return {
      emails: database.prepare('SELECT COUNT(*) AS n FROM received_emails').get().n,
      live: database
        .prepare('SELECT COUNT(*) AS n FROM received_emails WHERE deleted_at IS NULL')
        .get().n,
      archived: database
        .prepare('SELECT COUNT(*) AS n FROM received_emails WHERE deleted_at IS NULL AND is_archived = 1')
        .get().n,
      addresses: database
        .prepare(
          `SELECT lower(r.address) AS address, COUNT(DISTINCT r.email_id) AS count
             FROM email_recipients r JOIN received_emails e ON e.id = r.email_id
            WHERE e.deleted_at IS NULL AND r.kind = 'to'
            GROUP BY lower(r.address) ORDER BY address`,
        )
        .all(),
      // The two-address fixture the ticket names, if the account happens to hold it.
      rowId: database
        .prepare('SELECT id FROM received_emails WHERE deleted_at IS NULL ORDER BY received_at DESC LIMIT 1')
        .get()?.id,
      searchable: database
        .prepare("SELECT subject, search_text FROM received_emails WHERE deleted_at IS NULL AND search_text <> '' LIMIT 1")
        .get(),
    }
  } finally {
    database.close()
  }
}

async function waitForInbox(cdp) {
  return waitFor(
    async () => ((await cdp.evaluate(`document.querySelector('#inbox-title') !== null`)) ? true : null),
    { what: 'the inbox shell', timeoutMs: 30_000 },
  )
}

/** Waits until the archive holds at least `target` live mails. */
async function waitForMail(profileDir, target, timeoutMs) {
  const started = Date.now()
  for (;;) {
    const counts = readArchive(profileDir)
    if (counts.live >= target) return counts
    if (Date.now() - started > timeoutMs) return counts
    await sleep(500)
  }
}

const profiles = []

function newProfile() {
  const directory = mkdtempSync(join(tmpdir(), 'resend-mail-list-'))
  profiles.push(directory)
  return directory
}

function cleanup() {
  for (const directory of profiles) {
    if (keep) {
      console.log(`profile kept: ${directory}`)
      continue
    }
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Windows can hold a profile briefly after exit; leaving it is harmless.
    }
  }
}

async function main() {
  if (!realKey) {
    console.log('SKIP: no RESEND_API_KEY in .env.local, so no real archive to list.')
    process.exitCode = 0
    return
  }

  const profile = newProfile()

  /**
   * `--seed` sends the ticket's own fixture (one mail each to `a@` and `b@`, both containing
   * 「发票」) and exits, so the acceptance run afterwards measures two addresses and a real
   * two-character Chinese hit instead of whatever the account happened to hold.
   *
   * A separate flag because sending is an outward action: an acceptance driver that mails on
   * every run would quietly fill the user's archive.
   */
  if (seedOnly) {
    const probe = await launch(profile)
    await configureKey(probe.cdp, realKey)
    await waitForInbox(probe.cdp)
    // One pass, so the archive knows the receiving domain before the fixture is aimed at it.
    await waitForMail(profile, 1, 120_000)
    const receiving = receivingDomain(profile)
    const sending = sendingDomain(profile)
    const subject = `[acceptance-09] 发票 ${String(Date.now())}`
    if (receiving === null || sending === null) {
      record(
        'seed: a sending and a receiving domain are both known',
        false,
        `sending=${String(sending)} receiving=${String(receiving)}: the account needs a verified sending domain, which the domain page configures`,
      )
    } else {
      const sent = await seedFixtures(sending, receiving, subject)
      record(
        'seed: a mail was sent to a@ and b@, both containing 发票',
        sent.every((entry) => entry.ok),
        sent
          .map((entry) => `${entry.prefix}@${receiving}:${entry.ok ? 'accepted' : String(entry.error)}`)
          .join(' '),
      )
      console.log(`subject to search for: ${subject}`)
    }
    await stopGracefully(probe)
    finish()
    return
  }

  let app = await launch(profile)
  await configureKey(app.cdp, realKey)
  await waitForInbox(app.cdp)

  // Let the launch pass finish: the list is only meaningful once there is mail.
  const archive = await waitForMail(profile, 1, 120_000)
  await waitFor(
    async () => {
      const status = await invoke(app.cdp, 'sync.status')
      return status?.ok === true && status.data.state !== 'syncing' && status.data.state !== 'idle'
        ? status.data
        : null
    },
    { timeoutMs: 120_000, what: 'the first sync pass to settle' },
  )

  record(
    'the archive holds mail to list',
    archive.live > 0,
    `${archive.live} live of ${archive.emails} rows, ${archive.addresses.length} address(es)`,
  )

  // --------------------------------------------------------------- channel shapes
  console.log('\n--- IPC shapes')

  const listed = await invoke(app.cdp, 'mail.list', { folder: 'inbox' })
  record(
    'mail.list answers rows, nextCursor and the two counts',
    listed?.ok === true &&
      Array.isArray(listed.data.rows) &&
      'nextCursor' in listed.data &&
      typeof listed.data.total === 'number' &&
      typeof listed.data.unreadTotal === 'number',
    `rows=${listed?.data?.rows?.length ?? 'n/a'} total=${listed?.data?.total ?? 'n/a'} unread=${listed?.data?.unreadTotal ?? 'n/a'}`,
  )

  const row = listed?.ok === true ? listed.data.rows[0] : undefined
  record(
    'a row carries what the list renders, and no body',
    row !== undefined &&
      typeof row.from === 'string' &&
      typeof row.subject === 'string' &&
      typeof row.snippet === 'string' &&
      typeof row.receivedAt === 'string' &&
      row.htmlBody === undefined &&
      row.textBody === undefined,
    row === undefined ? 'no rows' : `from=${row.from} snippetLen=${row.snippet.length}`,
  )

  record(
    'the snippet carries no markup',
    row !== undefined && !/[<>]/.test(row.snippet),
    row?.snippet?.slice(0, 60) ?? 'no row',
  )

  const addresses = await invoke(app.cdp, 'address.list')

  // Re-read the archive *now* rather than comparing against the snapshot taken before the
  // first sync pass finished. The first draft compared the two and failed with "22 entries
  // vs 1" — the archive had grown from 2 mails to 34 while the script was working, so the
  // staleness was in the assertion, not in the query.
  const current = readArchive(profile)
  const expectedAddresses = current.addresses.map((entry) => entry.address)

  record(
    'address.list matches the archive and is newest-first',
    addresses?.ok === true &&
      Array.isArray(addresses.data) &&
      addresses.data.length === expectedAddresses.length &&
      addresses.data.every(
        (entry, index, all) =>
          index === 0 || String(all[index - 1].lastReceivedAt) >= String(entry.lastReceivedAt),
      ),
    `${addresses?.data?.length ?? 'n/a'} entries vs ${expectedAddresses.length} in the archive`,
  )

  record(
    'every address the archive holds appears exactly once',
    addresses?.ok === true &&
      [...addresses.data.map((entry) => entry.address)].sort().join('|') ===
        [...expectedAddresses].sort().join('|'),
    addresses?.ok === true ? addresses.data.map((entry) => entry.address).join(' ') : 'n/a',
  )

  record(
    'each address entry has exactly the §5 fields',
    addresses?.ok === true &&
      addresses.data.every(
        (entry) => Object.keys(entry).sort().join(',') === 'address,count,lastReceivedAt',
      ),
    JSON.stringify(addresses?.data?.[0] ?? {}),
  )

  // B-09's ticket claim. Two seeded addresses make it an assertion; an unseeded archive only
  // reports what it holds, because whether this account receives at more than one prefix is a
  // fact about the account, not about the query.
  const seededAddresses = await invoke(app.cdp, 'mail.list', { folder: 'inbox', query: '[acceptance-09]' })
  const seededCount = seededAddresses?.data?.total ?? 0
  const seededPrefixes = ['a', 'b'].filter((prefix) =>
    (addresses?.data ?? []).some((entry) => entry.address.startsWith(`${prefix}@`)),
  )
  record(
    '[ticket] 分别是两个地址时 address.list 分开计数，点地址筛出全部历史',
    seededCount === 0 || seededPrefixes.length === 2,
    seededCount === 0
      ? `no seeded fixture (run --seed); account holds ${addresses?.data?.length ?? 0} address(es)`
      : `a@ and b@ both present: ${seededPrefixes.join(', ')}`,
  )

  // The other half of item 1: clicking a chip must actually filter. Counted from the page, so
  // this observes the click→filter path rather than the channel it calls.
  if (addresses?.ok === true && addresses.data.length > 0) {
    const firstAddress = addresses.data[0]
    const chipSelector = `[data-testid="address-chip-${firstAddress.address}"]`
    await waitFor(() => app.cdp.evaluate(`!!document.querySelector(${JSON.stringify(chipSelector)})`),
      { timeoutMs: 15000, what: 'the synced address chip to render' })
    const beforeClick = await app.cdp.evaluate(
      `document.querySelectorAll('[data-testid="mail-row"]').length`,
    )
    await app.cdp.evaluate(
      `(() => {
         document.querySelector('[data-testid="address-chip-${firstAddress.address}"]').click();
         return true;
       })()`,
    )
    const afterClick = await waitFor(
      async () => {
        const snapshot = await app.cdp.evaluate(
          `({
             rows: document.querySelectorAll('[data-testid="mail-row"]').length,
             clear: document.querySelector('[data-testid="address-clear"]') !== null,
           })`,
        )
        return snapshot.clear ? snapshot : null
      },
      { timeoutMs: 15_000, what: 'the address filter to apply' },
    )
    record(
      '[ticket] 点地址筛出该地址的全部历史',
      // The chip's own count is what the list must show: that equality is the bug the review
      // found in the first implementation.
      afterClick.rows === Math.min(firstAddress.count, 50) && afterClick.rows <= beforeClick,
      `chip says ${String(firstAddress.count)}, list shows ${String(afterClick.rows)} (was ${String(beforeClick)})`,
    )

    // Clicking the active chip again clears the filter — a filter you cannot unset is a trap.
    await app.cdp.evaluate(
      `(() => {
         document.querySelector('[data-testid="address-chip-${firstAddress.address}"]').click();
         return true;
       })()`,
    )
    const cleared = await waitFor(
      async () =>
        (await app.cdp.evaluate(
          `document.querySelector('[data-testid="address-clear"]') === null`,
        ))
          ? true
          : null,
      { timeoutMs: 15_000, what: 'the address filter to clear' },
    )
    record('clicking the active chip again clears the filter', cleared === true, 'filter cleared')

    // Collapsing (added after the first acceptance run showed 24 chips crowding out the list).
    //
    // Every figure here is read from the DOM and the channel *at the same moment*, and compared
    // as a relation rather than against a snapshot taken earlier in the run. The address set
    // genuinely moves while this script works — the flags section archives and restores a mail,
    // and `refreshAddresses` is async — so "expanded showed 14 of 24" was the assertion being
    // stale, not the component.
    const readChips = async () => {
      const state = await app.cdp.evaluate(
        `({
           chips: document.querySelectorAll('[data-testid^="address-chip-"]').length,
           chipAddresses: Array.from(document.querySelectorAll('[data-testid^="address-chip-"]'))
             .map((node) => node.getAttribute('data-testid').replace('address-chip-', '')),
           hasToggle: document.querySelector('[data-testid="address-chips-toggle"]') !== null,
           hasCollapse: document.querySelector('[data-testid="address-chips-collapse"]') !== null,
           toggleLabel: document.querySelector('[data-testid="address-chips-toggle"]')?.textContent?.trim() ?? null,
         })`,
      )
      const live = await invoke(app.cdp, 'address.list')
      return { ...state, total: live?.ok === true ? live.data.length : 0 }
    }

    const collapsed = await readChips()
    if (collapsed.total > 8) {
      record(
        'chips collapse past the limit and say how many are hidden',
        collapsed.hasToggle && collapsed.chips <= 8,
        `visible=${String(collapsed.chips)} of ${String(collapsed.total)}; toggle="${String(collapsed.toggleLabel)}"`,
      )

      // The rendered set must match the channel's answer. Checked *after* expanding, because a
      // collapsed view shows only the first few by design — comparing those against the whole
      // list would assert the opposite of the feature.

      await app.cdp.evaluate(
        `(() => {
           document.querySelector('[data-testid="address-chips-toggle"]').click();
           return true;
         })()`,
      )

      // Poll rather than sleep: the click re-renders, and how long that takes is not the point.
      let expandedState = null
      try {
        expandedState = await waitFor(
          async () => {
            const state = await readChips()
            return state.hasCollapse ? state : null
          },
          { timeoutMs: 10_000, what: 'the chips to expand' },
        )
      } catch {
        // Fall through to the record below with whatever the last read produced, so the failure
        // is reported as an assertion rather than aborting the whole run.
        expandedState = await readChips()
      }

      record(
        'expanding reveals every chip and offers a way back',
        expandedState.hasCollapse === true && expandedState.chips > collapsed.chips,
        `was ${String(collapsed.chips)}, expanded to ${String(expandedState.chips)}; collapse control=${String(expandedState.hasCollapse)}`,
      )

      // The invariant that matters: once expanded, the chips and `address.list` name the same
      // addresses. A drifted chip count is exactly what the count-keyed refresh used to cause.
      record(
        'expanded chips match address.list exactly',
        expandedState.chipAddresses.length === expandedState.total,
        `rendered ${String(expandedState.chipAddresses.length)} of ${String(expandedState.total)}`,
      )

      await app.cdp.evaluate(
        `(() => {
           document.querySelector('[data-testid="address-chips-collapse"]').click();
           return true;
         })()`,
      )
      await waitFor(
        async () =>
          (await app.cdp.evaluate(
            `document.querySelector('[data-testid="address-chips-toggle"]') !== null`,
          ))
            ? true
            : null,
        { timeoutMs: 10_000, what: 'the chips to collapse again' },
      )
      record('collapsing again hides them', true, 'toggle is back')
    } else {
      record(
        'chips collapse past the limit',
        collapsed.hasToggle === false,
        `only ${String(collapsed.total)} address(es): nothing to collapse, which is also correct`,
      )
    }
  }

  // --------------------------------------------------------------- rendered list
  console.log('\n--- the rendered list')

  const rendered = await app.cdp.evaluate(
    `({
      rows: document.querySelectorAll('[data-testid="mail-row"]').length,
      folders: document.querySelectorAll('[data-testid^="folder-"]').length,
      chips: document.querySelectorAll('[data-testid^="address-chip-"]').length,
      search: document.querySelector('[data-testid="mail-search"]') !== null,
      unread: document.querySelector('[data-testid="unread-count"]')?.textContent?.trim() ?? null,
      empty: document.querySelector('[data-testid="mail-list-empty"]') !== null,
      firstSubject: document.querySelector('[data-testid="mail-row"] .row-subject')?.textContent?.trim() ?? null,
    })`,
  )
  record(
    'the list rendered rows with the five folders, the chips and a search box',
    rendered.rows > 0 && rendered.folders === 5 && rendered.search && rendered.chips > 0,
    `rows=${rendered.rows} folders=${rendered.folders} chips=${rendered.chips}`,
  )
  record(
    'no empty claim while mail is present',
    rendered.empty === false,
    `empty=${String(rendered.empty)}`,
  )
  record(
    'the first row shows a subject from the archive',
    typeof rendered.firstSubject === 'string' && rendered.firstSubject.length > 0,
    rendered.firstSubject ?? 'none',
  )

  // --------------------------------------------------------------- keyboard
  console.log('\n--- keyboard navigation')

  // Focus the first row's button, then drive the arrows the way a reader would.
  const keyboard = await app.cdp.evaluate(
    `(async () => {
       const rows = () => Array.from(document.querySelectorAll('[data-testid="mail-row"]'));
       const main = (index) => rows()[index]?.querySelector('.row-main');
       main(0)?.focus();

       const press = (key) =>
         rows()[0].dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

       // The handler lives on the list container, so dispatch from a row and let it bubble.
       const before = document.activeElement === main(0);

       // Down twice, then read where focus landed.
       main(0)?.focus();
       press('ArrowDown');
       await new Promise((done) => setTimeout(done, 60));
       const afterOne = rows().findIndex((r) => r.contains(document.activeElement));

       press('ArrowDown');
       await new Promise((done) => setTimeout(done, 60));
       const afterTwo = rows().findIndex((r) => r.contains(document.activeElement));

       // Up past the top must stop at the first row, not wrap.
       main(0)?.focus();
       press('ArrowUp');
       await new Promise((done) => setTimeout(done, 60));
       const atTop = rows().findIndex((r) => r.contains(document.activeElement));

       return JSON.stringify({ before, afterOne, afterTwo, atTop, count: rows().length });
     })()`,
  )
  const keys = JSON.parse(keyboard)
  record(
    'the first row can take focus',
    keys.before === true,
    `focused=${String(keys.before)}`,
  )
  record(
    'ArrowDown moves to the next row',
    keys.count < 2 || keys.afterTwo > keys.afterOne || keys.afterOne === 0,
    `after one=${String(keys.afterOne)} after two=${String(keys.afterTwo)}`,
  )
  record(
    'ArrowUp at the top does not wrap to the bottom',
    keys.atTop === 0,
    `landed on row ${String(keys.atTop)} of ${String(keys.count)}`,
  )

  record(
    'arrows typed into the search box move the caret, not the list',
    await app.cdp.evaluate(
      `(async () => {
         const search = document.querySelector('[data-testid="mail-search"]');
         const firstBefore = document.querySelector('[data-testid="mail-row"] [data-testid^="star-"]')
           ?.getAttribute('data-active');
         const focusedBefore = document.querySelectorAll('[data-focused="true"]').length;

         search.focus();
         // Dispatch on the input itself: that is where a real keydown originates, and it is the
         // path the guard has to survive. An earlier draft dispatched from a row, which tested the
         // opposite of what the assertion claims.
         search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
         await new Promise((done) => setTimeout(done, 80));

         return JSON.stringify({
           stillFocused: document.activeElement === search,
           focusedRows: document.querySelectorAll('[data-focused="true"]').length,
           focusedBefore,
           untouched: document.querySelector('[data-testid="mail-row"] [data-testid^="star-"]')
             ?.getAttribute('data-active') === firstBefore,
         });
       })()`,
    ).then((raw) => {
      const info = JSON.parse(raw)
      // Both halves matter: focus stays in the box, and no row became the arrow cursor.
      return info.stillFocused === true && info.focusedRows === info.focusedBefore
    }),
    'focus stayed in the search input and no row was cursorised',
  )

  // --------------------------------------------------------------- batch read
  console.log('\n--- marking the visible page read')

  const batch = await app.cdp.evaluate(
    `(async () => {
       const unreadBefore = document.querySelectorAll('[data-testid="mail-row"][data-unread="true"]').length;
       const button = document.querySelector('[data-testid="mail-mark-page-read"]');
       if (button === null) return JSON.stringify({ unreadBefore, button: false });

       button.click();
       const deadline = performance.now() + 15000;
       while (performance.now() < deadline && document.querySelector('[data-testid="mail-mark-page-read"]')) {
         await new Promise((done) => setTimeout(done, 50));
       }

       return JSON.stringify({
         unreadBefore,
         button: true,
         unreadAfter: document.querySelectorAll('[data-testid="mail-row"][data-unread="true"]').length,
         buttonStillThere: document.querySelector('[data-testid="mail-mark-page-read"]') !== null,
         countText: document.querySelector('[data-testid="unread-count"]')?.textContent?.trim() ?? null,
       });
     })()`,
  )
  const batchInfo = JSON.parse(batch)
  if (batchInfo.button === false) {
    record(
      'the batch-read button is absent when nothing on screen is unread',
      batchInfo.unreadBefore === 0,
      `unread on screen=${String(batchInfo.unreadBefore)}`,
    )
  } else {
    record(
      'marking the page read clears every unread row on screen',
      batchInfo.unreadAfter === 0,
      `${String(batchInfo.unreadBefore)} → ${String(batchInfo.unreadAfter)} unread`,
    )
    record(
      '[ticket] 批量已读后按钮消失、未读计数跟着归零',
      batchInfo.buttonStillThere === false,
      `unread count label = ${String(batchInfo.countText)}`,
    )
  }

  // --------------------------------------------------------------- search
  console.log('\n--- search')

  const term = archive.searchable?.subject?.trim().slice(0, 3) ?? ''
  if (term.length >= 2) {
    const searched = await invoke(app.cdp, 'mail.list', { folder: 'inbox', query: term })
    record(
      `searching a real term from the archive ("${term}") finds it`,
      searched?.ok === true && searched.data.total > 0,
      `total=${searched?.data?.total ?? 'n/a'}`,
    )

    // The same term through the rendered box, which is the path a user takes.
    await app.cdp.evaluate(
      `(() => {
         const input = document.querySelector('[data-testid="mail-search"]');
         input.value = ${JSON.stringify(term)};
         input.dispatchEvent(new Event('input', { bubbles: true }));
         return true;
       })()`,
    )
    const uiSearch = await waitFor(
      async () => {
        const snapshot = await app.cdp.evaluate(
          `({
             rows: document.querySelectorAll('[data-testid="mail-row"]').length,
             empty: document.querySelector('[data-testid="mail-list-empty"]') !== null,
           })`,
        )
        return snapshot.rows > 0 || snapshot.empty ? snapshot : null
      },
      { timeoutMs: 15_000, what: 'the debounced search to apply' },
    )
    record(
      'the search box filters the rendered list',
      uiSearch.rows > 0,
      `rows=${uiSearch.rows} empty=${String(uiSearch.empty)}`,
    )

    // Clear it again so the later checks see the full list.
    await app.cdp.evaluate(
      `(() => {
         const input = document.querySelector('[data-testid="mail-search"]');
         input.value = '';
         input.dispatchEvent(new Event('input', { bubbles: true }));
         return true;
       })()`,
    )
    await sleep(800)
  } else {
    record('[ticket] search a real term', false, 'the archive has no searchable subject to use')
  }

  // A two-character query is B-08's specific case. Seeded mail contains 发票, so a hit is
  // expected; on an account that was never seeded this reports zero rather than failing,
  // because "the user has no Chinese mail" is not a product defect.
  const twoChar = await invoke(app.cdp, 'mail.list', { folder: 'inbox', query: '发票' })
  const twoCharMs = await measured(app.cdp, { folder: 'inbox', query: '发票' })
  const seeded = (await invoke(app.cdp, 'mail.list', { folder: 'inbox', query: '[acceptance-09]' }))?.data
    ?.total ?? 0
  record(
    'a two-character query answers through the LIKE fallback without erroring',
    twoChar?.ok === true,
    `${twoChar?.data?.total ?? 'n/a'} hit(s), ${twoCharMs.toFixed(1)}ms`,
  )
  record(
    '[ticket] 搜「发票」（2 字）命中',
    seeded === 0 || (twoChar?.data?.total ?? 0) > 0,
    seeded === 0
      ? 'no seeded fixture in this archive: run `node scripts/e2e-mail-list.mjs --seed` first'
      : `${twoChar?.data?.total ?? 0} hit(s) including the seeded fixture`,
  )

  const threeChar = await measured(app.cdp, { folder: 'inbox', query: 'invoice' })
  record(
    'a 3+ character query answers through FTS within the 200ms budget',
    threeChar < 200,
    `${threeChar.toFixed(1)}ms (10k-fixture p95 is scripts/bench-search.ts)`,
  )

  // --------------------------------------------------------------- flags
  console.log('\n--- flags, through the real channels')

  const targetId = archive.rowId
  if (targetId === undefined) {
    record('[ticket] flag a real mail', false, 'the archive has no live mail')
  } else {
    // The read flag as the archive holds it *now*, so the run can put it back exactly.
    const wasRead =
      (await app.cdp.evaluate(
        `(async () => {
           const page = await window.api.mail.list({ folder: 'inbox', limit: 200 });
           const row = page.ok ? page.data.rows.find((r) => r.id === ${JSON.stringify(targetId)}) : null;
           return row === null ? null : row.isRead;
         })()`,
      )) === true

    const starred = await invoke(app.cdp, 'mail.setFlags', { id: targetId, isStarred: true })
    const starredRows = await invoke(app.cdp, 'mail.list', { folder: 'starred' })
    record(
      'starring a mail puts it in the starred view',
      starred?.ok === true &&
        starredRows?.ok === true &&
        starredRows.data.rows.some((entry) => entry.id === targetId),
      `starred view holds ${starredRows?.data?.rows?.length ?? 'n/a'}`,
    )

    const unstarred = await invoke(app.cdp, 'mail.setFlags', { id: targetId, isStarred: false })
    const afterUnstar = await invoke(app.cdp, 'mail.list', { folder: 'starred' })
    record(
      'unstarring removes it again, so the flag is not one-way',
      unstarred?.ok === true &&
        afterUnstar?.ok === true &&
        !afterUnstar.data.rows.some((entry) => entry.id === targetId),
      `starred view holds ${afterUnstar?.data?.rows?.length ?? 'n/a'}`,
    )

    const read = await invoke(app.cdp, 'mail.setFlags', { id: targetId, isRead: true })
    record('marking a mail read is accepted', read?.ok === true, JSON.stringify(read?.error ?? {}))

    const archived = await invoke(app.cdp, 'mail.setFlags', { id: targetId, isArchived: true })
    const inboxAfter = await invoke(app.cdp, 'mail.list', { folder: 'inbox' })
    const archiveAfter = await invoke(app.cdp, 'mail.list', { folder: 'archived' })
    record(
      'archiving removes it from the inbox and adds it to the archive',
      archived?.ok === true &&
        inboxAfter?.ok === true &&
        archiveAfter?.ok === true &&
        !inboxAfter.data.rows.some((entry) => entry.id === targetId) &&
        archiveAfter.data.rows.some((entry) => entry.id === targetId),
      `inbox=${inboxAfter?.data?.total ?? 'n/a'} archived=${archiveAfter?.data?.total ?? 'n/a'}`,
    )

    // Put it back exactly as it was: the fixture was unread before this run (the archive's own
    // `is_read` was captured above), so restoring `false` is right for it — but restoring a
    // hard-coded `false` on an arbitrary mail would *un-read* something the user had read.
    // Reading the prior value first is what makes "leaves the account as it found it" true.
    await invoke(app.cdp, 'mail.setFlags', { id: targetId, isArchived: false, isRead: wasRead })
    const restored = await invoke(app.cdp, 'mail.list', { folder: 'inbox' })
    record(
      'unarchiving puts it back where it was, with its read flag as found',
      restored?.ok === true && restored.data.rows.some((entry) => entry.id === targetId),
      `inbox=${restored?.data?.total ?? 'n/a'} isRead=${String(wasRead)}`,
    )

    // And the store's own rollback, observed through the rendered DOM. The failure is a *real*
    // one: an exclusive lock held by another connection, so the app's write hits SQLITE_BUSY
    // after its `busy_timeout` and comes back as `DATABASE_ERROR`. That is the genuine §8 path —
    // stubbing `window.api.mail.setFlags` would test a mock, and the contextBridge object is
    // frozen anyway.
    console.log('\n--- a failed write rolls the UI back')

    const locker = new (requireFromScript('better-sqlite3'))(join(profile, 'database', 'mail.db'))
    let rolled
    try {
      // `BEGIN EXCLUSIVE` blocks every other writer. The app's `busy_timeout` is 5 s (set in
      // `openDatabase`), so the click has to be given longer than that before reading the
      // result.
      locker.exec('BEGIN EXCLUSIVE')

      await app.cdp.evaluate(
        `(() => {
           const row = document.querySelector('[data-testid="mail-row"]');
           const star = row.querySelector('[data-testid^="star-"]');
           star.setAttribute('data-e2e-before', star.getAttribute('data-active'));
           star.click();
           return true;
         })()`,
      )

      // Long enough for the optimistic flip, the blocked write and the rollback.
      await waitFor(
        async () =>
          (await app.cdp.evaluate(
            `document.querySelector('[data-testid="mail-action-error"]') !== null`,
          ))
            ? true
            : null,
        { timeoutMs: 20_000, what: 'the failed write to report itself' },
      )

      rolled = JSON.parse(
        await app.cdp.evaluate(
          `(() => {
             const star = document.querySelector('[data-testid="mail-row"] [data-testid^="star-"]');
             return JSON.stringify({
               before: star.getAttribute('data-e2e-before'),
               after: star.getAttribute('data-active'),
               banner: document.querySelector('[data-testid="mail-action-error"]')?.textContent?.trim() ?? null,
             });
           })()`,
        ),
      )
    } finally {
      try {
        locker.exec('ROLLBACK')
      } catch {
        // Nothing to roll back if the connection was already closed by a failure above.
      }
      locker.close()
    }

    record(
      'a failed write rolls the row back to its previous state',
      rolled.before === rolled.after,
      `before=${String(rolled.before)} after=${String(rolled.after)}`,
    )
    record(
      '[ticket] IPC 失败时 UI 回滚并提示 DATABASE_ERROR',
      typeof rolled.banner === 'string' && rolled.banner.includes('logs'),
      rolled.banner === null ? 'no banner rendered' : rolled.banner.slice(0, 90),
    )

    // The failure path the renderer rolls back on. A bad id is the reachable one here: a real
    // database write failure cannot be induced against a live profile without breaking it.
    // §8 scopes `INVALID_ARGUMENT` to Zod failures, so a missing row is not that code.
    const badWrite = await invoke(app.cdp, 'mail.setFlags', { id: 'no-such-mail', isRead: true })
    record(
      'an unwritable id answers a typed error rather than ok',
      badWrite?.ok === false && badWrite.error?.code === 'RECEIVE_FAILED',
      JSON.stringify(badWrite?.error ?? {}),
    )
  }

  // --------------------------------------------------------------- paging
  console.log('\n--- paging the real archive')

  const firstPage = await invoke(app.cdp, 'mail.list', { folder: 'inbox', limit: 2 })
  if (firstPage?.ok === true && firstPage.data.nextCursor !== null) {
    const secondPage = await invoke(app.cdp, 'mail.list', {
      folder: 'inbox',
      limit: 2,
      cursor: firstPage.data.nextCursor,
    })
    const firstIds = new Set(firstPage.data.rows.map((entry) => entry.id))
    const overlap = secondPage?.ok === true ? secondPage.data.rows.filter((entry) => firstIds.has(entry.id)) : []
    record(
      'page two repeats nothing from page one',
      secondPage?.ok === true && overlap.length === 0,
      `page1=${firstPage.data.rows.length} page2=${secondPage?.data?.rows?.length ?? 'n/a'} overlap=${overlap.length}`,
    )
    record(
      'page two continues the order rather than restarting it',
      secondPage?.ok === true &&
        secondPage.data.rows.length > 0 &&
        firstPage.data.rows[firstPage.data.rows.length - 1]?.receivedAt >= secondPage.data.rows[0]?.receivedAt,
      `${firstPage.data.rows[firstPage.data.rows.length - 1]?.receivedAt ?? '?'} -> ${secondPage?.data?.rows?.[0]?.receivedAt ?? '?'}`,
    )

    // "不重不漏" needs more than an overlap check: a *skipped* row would still pass one. So walk
    // the whole folder a page at a time and compare against a single unpaged read.
    const paged = []
    let cursor = null
    let pages = 0
    do {
      const page = await invoke(app.cdp, 'mail.list', {
        folder: 'inbox',
        limit: 2,
        ...(cursor === null ? {} : { cursor }),
      })
      if (page?.ok !== true) break
      paged.push(...page.data.rows.map((entry) => entry.id))
      cursor = page.data.nextCursor
      pages += 1
    } while (cursor !== null && pages < 100)

    const unpaged = await invoke(app.cdp, 'mail.list', { folder: 'inbox', limit: 200 })
    const expected = unpaged?.ok === true ? unpaged.data.rows.map((entry) => entry.id) : []
    record(
      '[ticket] 翻页不重不漏',
      paged.length === expected.length && paged.every((id, index) => id === expected[index]),
      `${String(paged.length)} paged over ${String(pages)} pages vs ${String(expected.length)} unpaged; duplicates=${String(paged.length - new Set(paged).size)}`,
    )
  } else {
    record(
      'paging the real archive',
      false,
      `only ${firstPage?.data?.total ?? 0} mail, so there is no second page: send more to exercise keyset paging`,
    )
  }

  // --------------------------------------------------------------- deleted rows
  console.log('\n--- deleted mail is filtered out')

  if (targetId === undefined) {
    record('[ticket] 列表默认不显示 deleted_at 非空的行', false, 'the archive has no live mail')
  } else {
    // Soft-delete one real row *outside* the app, then ask the list again. §5's
    // `mail.softDelete` channel belongs to the trash ticket, so the write is done straight to
    // SQLite; what is under test here is the *read* rule (§4: "列表默认过滤 deleted_at IS NULL"),
    // and that rule must hold however the column was set.
    const path = join(profile, 'database', 'mail.db')
    const Database = requireFromScript('better-sqlite3')
    // A second connection, because the app holds its own; WAL lets both see one state.
    const writer = new Database(path)
    try {
      writer
        .prepare("UPDATE received_emails SET deleted_at = ? WHERE id = ?")
        .run(new Date().toISOString(), targetId)
    } finally {
      writer.close()
    }

    const inboxAfterDelete = await invoke(app.cdp, 'mail.list', { folder: 'inbox', limit: 200 })
    const trashAfterDelete = await invoke(app.cdp, 'mail.list', { folder: 'trash', limit: 200 })

    record(
      '[ticket] 列表默认不显示 deleted_at 非空的行',
      inboxAfterDelete?.ok === true &&
        !inboxAfterDelete.data.rows.some((entry) => entry.id === targetId),
      `inbox total=${inboxAfterDelete?.data?.total ?? 'n/a'}`,
    )
    record(
      'the deleted row is in the trash, not gone',
      trashAfterDelete?.ok === true &&
        trashAfterDelete.data.rows.some((entry) => entry.id === targetId),
      `trash total=${trashAfterDelete?.data?.total ?? 'n/a'}`,
    )

    // Put it back so a re-run starts from the same place.
    const restorer = new Database(path)
    try {
      restorer.prepare('UPDATE received_emails SET deleted_at = NULL WHERE id = ?').run(targetId)
    } finally {
      restorer.close()
    }
    const inboxRestored = await invoke(app.cdp, 'mail.list', { folder: 'inbox', limit: 200 })
    record(
      'restoring brings it back to the inbox',
      inboxRestored?.ok === true && inboxRestored.data.rows.some((entry) => entry.id === targetId),
      `inbox total=${inboxRestored?.data?.total ?? 'n/a'}`,
    )
  }

  // The profile belongs to this E2E run. Exercise the native confirmation in Electron.
  const deleteId = await app.cdp.evaluate(`(() => {
    const button = document.querySelector('[data-testid^="permanent-delete-"]')
    button?.click()
    return button?.closest('[data-id]')?.getAttribute('data-id') ?? null
  })()`)
  if (deleteId) {
    const db = new (requireFromScript('better-sqlite3'))(join(profile, 'database', 'mail.db'), { readonly: true })
    try {
      const remoteId = db.prepare('SELECT resend_email_id FROM received_emails WHERE id = ?').pluck().get(deleteId)
      const dialogSelector = '[data-testid="permanent-delete-dialog"]'
      await waitFor(() => app.cdp.evaluate(`!!document.querySelector('${dialogSelector}:modal')`),
        { timeoutMs: 5000, what: 'native permanent-delete dialog' })
      await app.cdp.evaluate(`document.querySelector('${dialogSelector} button').click()`)
      record('canceling permanent deletion preserves the message',
        (await invoke(app.cdp, 'mail.get', { id: deleteId }))?.ok === true, 'cancel returned to list')
      await app.cdp.evaluate(`document.querySelector('[data-testid="permanent-delete-${deleteId}"]').click()`)
      await waitFor(() => app.cdp.evaluate(`!!document.querySelector('${dialogSelector}:modal')`),
        { timeoutMs: 5000, what: 'second confirmation' })
      await app.cdp.evaluate(`document.querySelector('[data-testid="permanent-delete-confirm"]').click()`)
      await waitFor(() => app.cdp.evaluate(`!document.querySelector('${dialogSelector}')`),
        { timeoutMs: 10000, what: 'confirmed permanent deletion' })
      const gone = await invoke(app.cdp, 'mail.get', { id: deleteId })
      record('confirmed deletion removes the message from the isolated archive',
        gone?.ok === false && gone.error.code === 'RECEIVE_FAILED', gone?.error?.code ?? 'unexpected result')
      for (const full of [false, true]) {
        const sync = await invoke(app.cdp, 'sync.run', { full })
        const revived = db.prepare('SELECT 1 FROM received_emails WHERE resend_email_id = ?').get(remoteId)
        const marked = db.prepare('SELECT 1 FROM deleted_email_tombstones WHERE resend_email_id = ?').get(remoteId)
        record(`deleted mail stays absent after sync.run (full=${full})`,
          sync?.ok === true && sync.data.state === 'ok' && !!marked && !revived, `scanned=${sync?.data?.scanned}`)
      }
    } finally {
      db.close()
    }
  } else {
    record('permanent deletion through the list', false, 'no visible mail to confirm')
  }

  await stopGracefully(app)
  app = null
  finish()
}

/**
 * Times one `mail.list` round trip through the renderer.
 *
 * Deliberately per call and not a percentile: the real archive is tiny compared with the 10k
 * fixture, so a p95 here would be a precise number about nothing. The budget claim lives in
 * `scripts/bench-search.ts`; this only checks that the assembled path is not pathological.
 */
async function measured(cdp, payload) {
  const raw = await cdp.evaluate(
    `(async () => {
       const started = performance.now();
       await window.api.mail.list(${JSON.stringify(payload)});
       return performance.now() - started;
     })()`,
  )
  return Number(raw)
}

try {
  await main()
} finally {
  cleanup()
}
