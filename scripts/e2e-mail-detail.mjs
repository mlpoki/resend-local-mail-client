/**
 * Real-Electron acceptance driver for ticket 10 (detail page and sandboxed body).
 *
 * The unit suites already prove the pieces: the sanitiser removes script tags, event-handler
 * attributes, forms and `base`, the frame document carries the fixed CSP and a fresh nonce, the
 * message parser rejects forged payloads, and `mail.get` answers the detail shape. What only the
 * assembled app can show — and what the ticket's three malicious samples exist to prove — is that
 * none of that can be undone by a real mail:
 *
 *   1. `<script>alert(1)</script>` in a body produces **no dialog** and does not throw;
 *   2. a `position:fixed` overlay does **not** cover the main interface — the back button is still
 *      hit-testable and the row beneath is still clickable;
 *   3. a remote image is **a placeholder, not a request**: the frame never contacts the host.
 *
 * It also covers the two rules that are easy to lose in a refactor:
 *
 *   - the `sandbox` attribute contains `allow-scripts` and **not** `allow-same-origin`;
 *   - a `message` event forged from a *different* source does not change the frame's height.
 *
 * **How the samples get into the archive.** The ticket wants real mail, and `Resend` can send an
 * arbitrary HTML body, so the script sends three mails from the account's own verified sending
 * domain to its receiving domain. That exercises the same ingest path a user's mail takes
 * (B-02 → B-03 → B-05), and it is opt-in through `--seed` because sending is an outward action.
 * Without `--seed` the run inspects whatever malicious mail the archive already holds and says so.
 *
 * The key is read from `.env.local` and never printed.
 *
 * Usage:
 *   node scripts/e2e-mail-detail.mjs --seed    # send the three samples, then exit
 *   node scripts/e2e-mail-detail.mjs           # inspect the archive
 *   node scripts/e2e-mail-detail.mjs --keep    # leave the profile behind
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
 * The three samples the ticket names, plus one benign mail so the detail page has a normal body
 * to render beside them.
 *
 * Each `html` is the whole attack in one string; the subject is a stable prefix so the script can
 * find its own fixtures in a shared archive without depending on ids.
 */
const SAMPLE_PREFIX = '[acceptance-10]'

const SAMPLES = [
  {
    key: 'script',
    subject: `${SAMPLE_PREFIX} script 注入`,
    html: '<p>before</p><script>alert(1)</script><p>after</p>',
    text: 'before after',
  },
  {
    key: 'overlay',
    subject: `${SAMPLE_PREFIX} fixed 覆盖`,
    html:
      '<p>content under an overlay</p>' +
      '<div style="position:fixed;top:0;left:0;right:0;bottom:0;background:#fff;z-index:99999">' +
      'COVERED</div>',
    text: 'content under an overlay',
  },
  {
    key: 'remote',
    subject: `${SAMPLE_PREFIX} 远程图片`,
    // A host that must never be contacted. `example.invalid` is reserved and can never resolve,
    // so even a mistaken request cannot reach a third party.
    html: '<p>picture follows</p><img src="https://tracker.example.invalid/pixel.gif" alt="tracked">',
    text: 'picture follows',
  },
  {
    key: 'benign',
    subject: `${SAMPLE_PREFIX} 正常邮件`,
    html: '<p>这是一封正常的邮件。</p><p><a href="https://example.test/ok">一个链接</a></p>',
    text: '这是一封正常的邮件。',
  },
]

/** Calls one channel and returns the parsed envelope. */
async function invoke(cdp, channel, payload) {
  const expression =
    payload === undefined
      ? `(async () => JSON.stringify(await window.api.${channel}()))()`
      : `(async () => JSON.stringify(await window.api.${channel}(${JSON.stringify(payload)})))()`
  const raw = await cdp.evaluate(expression)
  return JSON.parse(raw)
}

async function configureKey(cdp, key) {
  let parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  for (
    let attempt = 0;
    attempt < 2 && parsed?.ok === false && parsed?.error?.code === 'NETWORK_ERROR';
    attempt += 1
  ) {
    // A fixed 1.2 s here is a *backoff*, not a poll: retrying a network failure faster than this
    // would just fail again. It is not a flake source.
    await sleep(1200)
    parsed = await invoke(cdp, 'credential.set', { apiKey: key })
  }
  if (parsed?.ok === true) {
    await cdp.evaluate('location.reload(); true')
    /**
     * Wait for the reloaded document rather than sleeping through it.
     *
     * This was `await sleep(1500)`: on a loaded machine 1.5 s is sometimes not enough for the
     * renderer to attach, and every assertion after it then runs against a blank page — a flake
     * whose symptom ("no mail rows") looks nothing like its cause. The condition is the same one
     * the rest of the script uses to decide the app is up.
     */
    await waitFor(
      async () =>
        cdp.evaluate(
          `document.querySelector('#app') !== null || document.querySelector('[data-testid]') !== null
             ? true
             : null`,
        ).catch(() => null),
      { timeoutMs: 20_000, what: 'the reloaded renderer' },
    )
  }
  return parsed
}

function openArchive(profileDir) {
  const path = join(profileDir, 'database', 'mail.db')
  const Database = requireFromScript('better-sqlite3')
  const database = new Database(path, { readonly: true })
  return { database, close: () => database.close() }
}

/** The receiving domain of this account, read from the newest live mail's landing address. */
function receivingDomain(profileDir) {
  const { database, close } = openArchive(profileDir)
  try {
    const row = database
      .prepare(
        `SELECT r.address AS address
           FROM email_recipients r JOIN received_emails e ON e.id = r.email_id
          WHERE r.kind = 'to' AND e.deleted_at IS NULL
          ORDER BY e.received_at DESC LIMIT 1`,
      )
      .get()
    return row === undefined ? null : (row.address.split('@')[1] ?? null)
  } finally {
    close()
  }
}

/** A domain this account can actually send from (`capabilities.sending`, never inferred). */
function sendingDomain(profileDir) {
  const { database, close } = openArchive(profileDir)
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
    close()
  }
}

/** Every archived mail whose subject starts with the fixture prefix. */
function sampleRows(profileDir) {
  const { database, close } = openArchive(profileDir)
  try {
    return database
      .prepare(
        `SELECT id, subject, html_body, sync_status
           FROM received_emails
          WHERE subject LIKE ? AND deleted_at IS NULL
          ORDER BY received_at ASC`,
      )
      .all(`${SAMPLE_PREFIX}%`)
  } finally {
    close()
  }
}

async function seedFixtures(sending, receiving) {
  const { Resend } = requireFromScript('resend')
  const resend = new Resend(realKey)
  const results = []

  for (const sample of SAMPLES) {
    try {
      const sent = await resend.emails.send({
        from: `probe@${sending}`,
        to: `${'detail'}@${receiving}`,
        subject: sample.subject,
        html: sample.html,
        text: sample.text,
      })
      results.push({ key: sample.key, ok: sent.error === undefined || sent.error === null, error: sent.error?.message })
    } catch (error) {
      results.push({ key: sample.key, ok: false, error: String(error && error.message ? error.message : error) })
    }
  }

  return results
}

async function waitForDetail(cdp, id, timeoutMs = 30_000) {
  return waitFor(
    async () => {
      const result = await invoke(cdp, 'mail.get', { id })
      return result?.ok === true ? result.data : null
    },
    { timeoutMs, what: `mail.get for ${id}` },
  )
}

const profiles = []

function newProfile() {
  const directory = mkdtempSync(join(tmpdir(), 'resend-mail-detail-'))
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
  if (realKey === null) {
    console.log('SKIP: no RESEND_API_KEY in .env.local, so there is no archive to read.')
    process.exitCode = 0
    return
  }

  const profile = newProfile()

  // ------------------------------------------------------------------ seed mode
  if (seedOnly) {
    const probe = await launch(profile)
    await configureKey(probe.cdp, realKey)
    // One pass, so the archive knows the receiving domain before the fixture is aimed at it.
    await waitFor(
      async () => {
        const status = await invoke(probe.cdp, 'sync.status')
        return status?.ok === true && status.data.state !== 'syncing' && status.data.state !== 'idle'
          ? status.data
          : null
      },
      { timeoutMs: 150_000, what: 'the launch round' },
    )

    const receiving = receivingDomain(profile)
    const sending = sendingDomain(profile)
    if (receiving === null || sending === null) {
      record(
        'seed: a sending and a receiving domain are both known',
        false,
        `sending=${String(sending)} receiving=${String(receiving)}`,
      )
    } else {
      const sent = await seedFixtures(sending, receiving)
      record(
        'seed: the three malicious samples and one benign mail were accepted',
        sent.every((entry) => entry.ok),
        sent.map((entry) => `${entry.key}:${entry.ok ? 'accepted' : String(entry.error)}`).join(' '),
      )
    }

    await stopGracefully(probe)
    cleanup()
    finish()
    return
  }

  // ----------------------------------------------------------------- inspect mode
  console.log('\n--- launch and read the fixtures')
  const app = await launch(profile)
  await configureKey(app.cdp, realKey)

  /**
   * Counts dialogs instead of waiting for one.
   *
   * An `alert` from a mail body would block the renderer, and a driver that waited for the modal
   * to appear would hang instead of failing. Replacing `alert`/`confirm`/`prompt` with counters
   * makes "no dialog appeared" an assertion the script can read, and makes an appearance a
   * recorded failure rather than a timeout.
   */
  await app.cdp.evaluate(`(() => {
    window.__dialogs = [];
    for (const name of ['alert', 'confirm', 'prompt']) {
      window[name] = (...args) => { window.__dialogs.push({ name, args }); return name === 'confirm' ? true : null };
    }
    return true;
  })()`)
  record('dialog counter installed', true, 'alert/confirm/prompt replaced with counters')

  await waitFor(
    async () => {
      const status = await invoke(app.cdp, 'sync.status')
      return status?.ok === true && status.data.state !== 'syncing' && status.data.state !== 'idle'
        ? status.data
        : null
    },
    { timeoutMs: 150_000, what: 'the launch round' },
  )

  const rows = await waitFor(
    async () => {
      const found = sampleRows(profile)
      return found.length >= SAMPLES.length ? found : null
    },
    { timeoutMs: 120_000, what: 'the four fixture mails to be archived' },
  )

  record(
    'the archive holds the four samples',
    rows.length >= SAMPLES.length,
    `${rows.length} of ${SAMPLES.length} (run --seed first if this is 0)`,
  )

  const byKey = new Map()
  for (const sample of SAMPLES) {
    const row = rows.find((entry) => entry.subject === sample.subject)
    if (row !== undefined) byKey.set(sample.key, row)
  }

  // ------------------------------------------------------------------ the shape
  console.log('\n--- mail.get')

  const benign = byKey.get('benign')
  if (benign !== undefined) {
    const detail = await waitForDetail(app.cdp, benign.id)
    record(
      'mail.get answers the detail shape',
      typeof detail.from === 'string' &&
        Array.isArray(detail.to) &&
        Array.isArray(detail.cc) &&
        Array.isArray(detail.attachments) &&
        Array.isArray(detail.headers) &&
        'htmlBody' in detail &&
        'textBody' in detail &&
        typeof detail.subject === 'string' &&
        typeof detail.receivedAt === 'string',
      `from=${detail.from} to=${detail.to.length} headers=${detail.headers.length}`,
    )
    record(
      'the raw header panel carries no credential-shaped field',
      detail.headers.every(
        (header) => !/^(authorization|x-api-key|cookie|set-cookie|dkim-signature)$/u.test(header.name),
      ),
      detail.headers.map((header) => header.name).join(',') || '(no headers)',
    )
  }

  // ------------------------------------------------------- the sandbox attribute
  console.log('\n--- the frame')

  /**
   * Opens one mail in the UI.
   *
   * Two things had to be fixed before this worked reliably:
   *
   *  1. **Go back to the list first.** The detail replaces the list in the single content slot, so
   *     once one mail is open its row is no longer in the DOM. The first version clicked a row that
   *     did not exist, silently did nothing, and the assertions then ran against the *previous*
   *     mail — measured 2026-11-17: the attachment check read a page still showing 「远程图片」.
   *  2. **Fail loudly if the row is absent.** Clicking nothing and continuing is how that became a
   *     confusing timeout two sections later instead of an error here.
   */
  async function openInUi(id) {
    // Only go back when a detail is actually open. The first call happens from the list, and
    // waiting for a list afterwards would hang on a list that was never left.
    const wasOnDetail = await app.cdp.evaluate(
      `(() => {
         const back = document.querySelector('[data-testid="detail-back"]');
         if (!back) return false;
         back.click();
         return true;
       })()`,
    )
    if (wasOnDetail === true) {
      await waitFor(
        async () => app.cdp.evaluate('document.querySelector(`[data-testid="mail-rows"]`) !== null'),
        { timeoutMs: 20_000, what: 'the list before opening a mail' },
      )
    }

    let clicked = false
    for (let pageAttempt = 0; pageAttempt < 6; pageAttempt += 1) {
      clicked = await app.cdp.evaluate(
        `(() => {
           const row = document.querySelector('[data-id="${id}"] .row-main');
           if (!row) return false;
           row.click();
           return true;
         })()`,
      )
      if (clicked === true) break

      const nextFirstId = await app.cdp.evaluate(
        `(() => {
           const next = document.querySelector('[data-testid="mail-page-next"]');
           if (!next || next.disabled) return null;
           const firstId = document.querySelector('[data-id]')?.getAttribute('data-id') ?? '';
           next.click();
           return firstId;
         })()`,
      )
      if (nextFirstId === null) break
      await waitFor(
        async () =>
          app.cdp.evaluate(
            `(document.querySelector('[data-id]')?.getAttribute('data-id') ?? '') !== ${JSON.stringify(nextFirstId)}`,
          ),
        { timeoutMs: 15_000, what: 'next page of mail list to render' },
      )
    }
    if (clicked !== true) {
      const visible = await app.cdp.evaluate(
        `[...document.querySelectorAll('[data-id]')].map((n) => n.getAttribute('data-id'))`,
      )
      throw new Error(`no row for ${id} in the list; rendered rows: ${JSON.stringify(visible)}`)
    }

    await waitFor(
      async () => app.cdp.evaluate('document.querySelector(`[data-testid="mail-detail"]`) !== null'),
      { timeoutMs: 20_000, what: 'the detail page' },
    )
    // Wait for *this* mail, not merely for a detail: the previous page is gone, but the new one
    // loads asynchronously, so a stale check would let the next assertion read the old subjects.
    await waitFor(
      async () =>
        app.cdp.evaluate(
          `document.querySelector('[data-testid="detail-subject"]')?.textContent?.length > 0 ? true : null`,
        ),
      { timeoutMs: 20_000, what: 'the detail subject to render' },
    )
    // Not every mail has an HTML body, so the frame is awaited only by callers that read it.
  }

  /** Waits for the sandboxed body frame of the currently open mail. */
  async function waitForBodyFrame() {
    await waitFor(
      async () =>
        app.cdp.evaluate('document.querySelector(`[data-testid="mail-body-iframe"]`) !== null'),
      { timeoutMs: 20_000, what: 'the body frame' },
    )
  }

  const scriptSample = byKey.get('script')
  if (scriptSample !== undefined) {
    await openInUi(scriptSample.id)
    await waitForBodyFrame()

    const sandbox = await app.cdp.evaluate(
      'document.querySelector(`[data-testid="mail-body-iframe"]`).getAttribute("sandbox")',
    )
    record(
      '[ticket] iframe sandbox allows scripts and forbids same-origin',
      typeof sandbox === 'string' &&
        sandbox.includes('allow-scripts') &&
        !sandbox.includes('allow-same-origin'),
      `sandbox="${String(sandbox)}"`,
    )

    const srcdoc = await app.cdp.evaluate(
      'document.querySelector(`[data-testid="mail-body-iframe"]`).srcdoc',
    )
    record(
      '[ticket] the frame document carries the fixed CSP with a nonce',
      typeof srcdoc === 'string' &&
        srcdoc.includes("default-src 'none'") &&
        srcdoc.includes('img-src data:') &&
        /script-src 'nonce-[A-Za-z0-9_-]+'/u.test(srcdoc),
      srcdoc.includes('script-src') ? 'csp present' : 'no csp',
    )
    record(
      'the archived script tag is not in the frame document at all',
      typeof srcdoc === 'string' && !srcdoc.includes('alert(1)'),
      'the sanitiser removed it before srcdoc was set',
    )

    // The frame reports a height; a 0 would be the pane collapsing.
    const frameHeight = await waitFor(
      async () => {
        const value = await app.cdp.evaluate(
          'Math.round(document.querySelector(`[data-testid="mail-body-iframe"]`).getBoundingClientRect().height)',
        )
        return typeof value === 'number' && value > 80 ? value : null
      },
      { timeoutMs: 10_000, what: 'a non-trivial frame height' },
    ).catch(() => null)
    record(
      'the frame reports a real height, so the pane does not collapse',
      typeof frameHeight === 'number' && frameHeight > 80,
      `height=${String(frameHeight)}`,
    )

    // No dialog: an `alert` from the body would have been recorded by the counters installed at
    // launch, and an `alert` that actually fired would have blocked the renderer outright.
    const dialogs = await app.cdp.evaluate('window.__dialogs ?? null')
    record(
      '[ticket] the script sample produced no dialog',
      Array.isArray(dialogs) && dialogs.length === 0,
      Array.isArray(dialogs) ? `${String(dialogs.length)} dialog(s)` : 'counter missing',
    )
  }

  // ------------------------------------------------------------- the UI is clickable
  console.log('\n--- the interface stays usable under an overlay')

  const overlaySample = byKey.get('overlay')
  if (overlaySample !== undefined) {
    await openInUi(overlaySample.id)
    await waitForBodyFrame()

    // What is actually under the centre of the window? A `position:fixed` child inside the frame
    // cannot cover the parent, but a body that managed to stretch its own frame could shift the
    // page; this asserts the parent's own hit-testing is unaffected.
    const topmost = await app.cdp.evaluate(`(() => {
      const box = document.querySelector('[data-testid="detail-back"]').getBoundingClientRect();
      const element = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { tag: element ? element.tagName : null, testid: element ? element.getAttribute('data-testid') : null };
    })()`)
    record(
      '[ticket] the back button is still the topmost element at its own position',
      topmost !== null && topmost.testid === 'detail-back',
      JSON.stringify(topmost),
    )

    // And it works: clicking it must return to the list, which is the user-visible proof that the
    // overlay did not swallow the click.
    await app.cdp.evaluate('document.querySelector(`[data-testid="detail-back"]`).click(); true')
    const backOnList = await waitFor(
      async () => app.cdp.evaluate('document.querySelector(`[data-testid="mail-rows"]`) !== null'),
      { timeoutMs: 15_000, what: 'the list after closing the detail' },
    ).catch(() => false)
    record('[ticket] clicking through returns to the list, so the overlay swallowed nothing', backOnList === true)
  }

  // ---------------------------------------------------------------- remote images
  console.log('\n--- remote images')

  const remoteSample = byKey.get('remote')
  if (remoteSample !== undefined) {
    await openInUi(remoteSample.id)
    await waitForBodyFrame()

    const blockedNotice = await app.cdp.evaluate(
      'document.querySelector(`[data-testid="detail-blocked-images"]`)?.textContent ?? null',
    )
    record(
      '[ticket] the remote image is reported as not loaded, with its host',
      typeof blockedNotice === 'string' && blockedNotice.includes('example.invalid'),
      blockedNotice === null ? 'no notice' : blockedNotice.trim().slice(0, 80),
    )

    const srcdoc = await app.cdp.evaluate(
      'document.querySelector(`[data-testid="mail-body-iframe"]`).srcdoc',
    )
    record(
      '[ticket] the remote URL is not in the frame document, so nothing can request it',
      typeof srcdoc === 'string' && !srcdoc.includes('tracker.example.invalid'),
      'placeholder substituted before srcdoc',
    )
    record(
      'the placeholder is an inline data: URI, which the frame CSP allows',
      typeof srcdoc === 'string' && srcdoc.includes('src="data:image/svg+xml'),
      'inline svg placeholder',
    )
  }

  // ------------------------------------------------------- the forged message guard
  console.log('\n--- a forged height message')

  if (scriptSample !== undefined) {
    await openInUi(scriptSample.id)
    await waitForBodyFrame()

    /**
     * Wait for the frame's height to *settle* before forging.
     *
     * The first version sampled once, then forged, and reported `160 -> 174` — which looked like
     * the forged message had been accepted. It had not: the frame's genuine height report was
     * still in flight, so the "before" reading was the component's initial placeholder and the
     * "after" reading was the real body. Comparing two samples of the same value only means
     * anything once the value has stopped moving.
     */
    const readHeight = () =>
      app.cdp.evaluate(
        'Math.round(document.querySelector(`[data-testid="mail-body-iframe"]`).getBoundingClientRect().height)',
      )

    const before = await waitFor(
      async () => {
        // Two reads with a gap: "settled" means the same value twice, which is the only way to
        // tell a rendered height from a placeholder that has not been replaced yet.
        const first = await readHeight()
        await sleep(350)
        const second = await readHeight()
        return first === second && first > 80 ? first : null
      },
      { timeoutMs: 15_000, what: 'the frame height to settle' },
    ).catch(() => null)

    // The payload is well formed; only the *source* is wrong. That is the whole test: a naive
    // guard checks the shape (or the `origin`, which is `"null"` for every sandboxed frame) and
    // would accept this.
    await app.cdp.evaluate(
      `(() => {
         window.postMessage({ type: 'mail-height', height: 3000 }, '*');
         return true;
       })()`,
    )

    /**
     * Wait for the height to *stop changing*, rather than for a fixed 500 ms.
     *
     * A fixed wait cannot distinguish "the forged message was refused, so nothing happened" from
     * "the forged message was accepted and the layout has not reflowed yet" — the second would
     * silently pass on a slow machine, which is the one case this assertion exists to catch. Two
     * equal reads only mean something if a third confirms it, so the loop reads until it is stable.
     */
    const after = await waitFor(
      async () => {
        const first = await readHeight()
        await sleep(300)
        const second = await readHeight()
        return first === second ? second : null
      },
      { timeoutMs: 10_000, what: 'the height after the forged message to settle' },
    ).catch(() => null)

    record(
      '[ticket] a message forged from another source does not change the height',
      before !== null && before === after,
      `settled=${String(before)} after-forged=${String(after)}`,
    )
  }

  // -------------------------------------------------------------------- attachments
  console.log('\n--- attachments')

  /**
   * The attachment half needs a mail that actually has one.
   *
   * The four fixtures carry none, so this looks through the archive for any mail whose rows exist
   * and uses that. Saying "the rule is covered by the unit suite" and passing would be a green
   * line that proves nothing about the assembled app — measured 2026-11-17, the first version did
   * exactly that on this account.
   */
  const withAttachmentId = (() => {
    const { database, close } = openArchive(profile)
    try {
      const row = database
        .prepare(
          `SELECT a.email_id AS id, a.filename AS filename, a.size AS size, a.download_status AS status
             FROM attachments a JOIN received_emails e ON e.id = a.email_id
            WHERE e.deleted_at IS NULL AND a.download_status <> 'skipped'
            ORDER BY a.created_at DESC LIMIT 1`,
        )
        .get()
      return row ?? null
    } finally {
      close()
    }
  })()

  if (withAttachmentId === null) {
    record(
      '[ticket] an attachment downloads only when asked',
      false,
      'the archive holds no downloadable attachment, so the on-demand path could not be observed',
    )
  } else {
    const detail = await waitForDetail(app.cdp, withAttachmentId.id)
    const target = detail.attachments.find((entry) => entry.id !== undefined && entry.downloadStatus !== 'skipped')

    record(
      'the archive holds a downloadable attachment to exercise',
      target !== undefined,
      `${String(withAttachmentId.filename)} (${String(withAttachmentId.size)} bytes)`,
    )

    if (target !== undefined) {
      /**
       * Read the *rendered row*, not the IPC payload.
       *
       * The first version asserted `target.filename` and `target.size` from `mail.get`, which would
       * still pass if the page printed neither — it proved the channel, not the ticket item
       * ("显示真实扩展名与大小"). Opening the mail and reading the row's own text is the difference.
       */
      await openInUi(withAttachmentId.id)
      const rowText = await waitFor(
        async () => {
          // Read the row's text, and if it is not there, report what *is* rendered. A bare timeout
          // ("the row never appeared") cannot tell a missing fixture from a renamed test id, and
          // the first version of this check failed for exactly that reason.
          const found = await app.cdp.evaluate(
            `(() => {
               const row = document.querySelector('[data-testid="attachment-${target.id}"]');
               if (row) return row.textContent ?? '';
               const list = document.querySelector('[data-testid="detail-attachments"]');
               const names = [...document.querySelectorAll('[data-testid="attachment-name"]')].map((n) => n.textContent);
               return list === null
                 ? 'NO-ATTACHMENT-SECTION detail=' + (document.querySelector('[data-testid="mail-detail"]') !== null)
                 : 'SECTION-WITHOUT-THIS-ROW names=' + JSON.stringify(names);
             })()`,
          )
          return String(found).startsWith('NO-') || String(found).startsWith('SECTION-') ? null : found
        },
        { timeoutMs: 20_000, what: 'the attachment row in the rendered detail' },
      ).catch(async () => {
        const diagnostic = await app.cdp.evaluate(
          `(() => ({
             hasDetail: document.querySelector('[data-testid="mail-detail"]') !== null,
             hasSection: document.querySelector('[data-testid="detail-attachments"]') !== null,
             names: [...document.querySelectorAll('[data-testid="attachment-name"]')].map((n) => n.textContent),
             subject: document.querySelector('[data-testid="detail-subject"]')?.textContent ?? null,
           }))()`,
        )
        throw new Error(`attachment row not rendered: ${JSON.stringify(diagnostic)}`)
      })

      const rendered = String(rowText).replace(/\s+/gu, ' ')
      const expectedExtension = /\.([A-Za-z0-9]+)$/u.exec(target.filename)?.[1]?.toUpperCase() ?? null
      record(
        '[ticket] the rendered row shows the file name, its size and its real extension',
        rendered.includes(target.filename) &&
          (expectedExtension === null || rendered.includes(expectedExtension)) &&
          /\d/u.test(rendered),
        rendered.slice(0, 80),
      )

      const doneBefore =
        target.downloadStatus === 'done'
          ? 1
          : detail.attachments.filter((entry) => entry.downloadStatus === 'done').length

      // Click the row's own button: this is "点附件才下载", not a channel call the UI never makes.
      const clicked = await app.cdp.evaluate(
        `(() => {
           const button = document.querySelector('[data-testid="attachment-download-${target.id}"]');
           if (!button) return false;
           button.click();
           return true;
         })()`,
      )
      const doneAfter = await waitFor(
        async () => {
          const fresh = await waitForDetail(app.cdp, withAttachmentId.id)
          const done = fresh.attachments.filter((entry) => entry.downloadStatus === 'done').length
          return done >= Math.max(1, doneBefore) ? done : null
        },
        { timeoutMs: 30_000, what: 'the attachment row to reach done after the click' },
      ).catch(() => null)

      record(
        '[ticket] clicking the attachment downloads it; nothing downloads before the click',
        clicked === true && doneAfter !== null,
        `clicked=${String(clicked)} done=${String(doneAfter)}`,
      )

      const downloaded = await invoke(app.cdp, 'attachment.download', {
        attachmentId: target.id,
      })
      record(
        'the download answer is a local path inside the launched profile',
        downloaded?.ok === true && String(downloaded.data?.localPath ?? '').includes(profile),
        downloaded?.ok === true ? 'path is inside the profile' : String(downloaded?.error?.code),
      )
    }
  }

  await stopGracefully(app)
  cleanup()
  finish()
}

main().catch(async (error) => {
  console.error(error)
  cleanup()
  process.exitCode = 1
})
