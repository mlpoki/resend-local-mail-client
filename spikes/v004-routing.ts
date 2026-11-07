/**
 * V-004 · Do Inbox-registered addresses still reach Catch-all? (S-03)
 *
 * ADR-0001 assumes every address under a receiving domain lands in one place.
 * If registering an Inbox for that domain makes its mail invisible to
 * `emails.receiving.list`, the ADR's "mail silently disappears" risk is real and
 * A-11's empty-state copy must say so explicitly.
 *
 * Procedure (exactly what S-03 asks for):
 *   1. create 1 Inbox under the receiving domain (free plan allows 3);
 *   2. send one mail to the Inbox address, one to an unregistered same-domain address;
 *   3. poll `emails.receiving.list` and record whether each subject is visible;
 *   4. delete the Inbox and re-check, so the probe leaves no configuration behind.
 *
 * Addresses are never printed; the two samples are identified by the subject
 * markers this script writes.
 *
 * Exit codes: 0 = measured, 1 = API error, 2 = no key, 3 = could not create an Inbox
 * (the probe is then inconclusive, not failed).
 *
 * Usage: pnpm exec tsx spikes/v004-routing.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const KEY = requireApiKey();
const resend = new Resend(KEY);
const DOMAIN = process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia';
const INBOX_ADDRESS = `route-probe@${DOMAIN}`;
const UNREGISTERED_ADDRESS = `catchall-probe@${DOMAIN}`;
const FROM = `probe@${DOMAIN}`;
const MARK_INBOX = '[spike] v004 inbox route';
const MARK_CATCHALL = '[spike] v004 catchall route';
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 90_000;

async function subjectsVisible(): Promise<{ inbox: boolean; catchall: boolean; total: number }> {
  const listed = await resend.emails.receiving.list({ limit: 100 });
  if (listed.error) throw new Error(`${listed.error.name}: ${listed.error.message}`);
  const subjects = listed.data.data.map((item) => item.subject);
  return {
    inbox: subjects.includes(MARK_INBOX),
    catchall: subjects.includes(MARK_CATCHALL),
    total: subjects.length,
  };
}

async function waitFor(marker: 'inbox' | 'catchall', timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const seen = await subjectsVisible();
    if (seen[marker]) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return false;
}

console.log(`resend 6.37.0 | V-004 routing probe on one domain`);
console.log('');

const before = await subjectsVisible();
console.log(`received emails before the probe : ${before.total}`);

// ---- 1. create the inbox ----------------------------------------------------
const created = await resend.inboxes.create({ emailAddress: INBOX_ADDRESS, name: 'v004 routing probe' });
if (created.error) {
  console.log(`inbox creation FAILED: ${created.error.name} — ${created.error.message}`);
  console.log('=> the probe is inconclusive on this account/plan; nothing was changed.');
  process.exit(3);
}
const inboxId = created.data?.id;
console.log(`inbox created                   : id=${inboxId}`);

let deleted = false;
try {
  const inboxBefore = await resend.inboxes.get(inboxId ?? INBOX_ADDRESS);
  if (inboxBefore.error) {
    console.log(`inboxes.get failed: ${inboxBefore.error.name} — ${inboxBefore.error.message}`);
  } else {
    console.log(`inbox state before sending      : unread=${inboxBefore.data.unread} last_received=${inboxBefore.data.last_received ?? 'null'}`);
  }

  // ---- 2. two samples -------------------------------------------------------
  for (const [label, to, subject] of [
    ['to the Inbox address', INBOX_ADDRESS, MARK_INBOX],
    ['to an unregistered address', UNREGISTERED_ADDRESS, MARK_CATCHALL],
  ] as const) {
    const sent = await resend.emails.send({ from: FROM, to, subject, text: `${subject} probe` });
    console.log(`send ${label.padEnd(28)}: ${sent.error ? `FAILED ${sent.error.name}` : `accepted id=${sent.data?.id}`}`);
  }

  // ---- 3. did Catch-all still see them? ------------------------------------
  const sawInbox = await waitFor('inbox', POLL_TIMEOUT_MS);
  const sawCatchall = await waitFor('catchall', POLL_TIMEOUT_MS);
  const after = await subjectsVisible();

  console.log('');
  console.log('--- result while the Inbox exists');
  console.log(`mail to the Inbox address visible in receiving.list        : ${sawInbox}`);
  console.log(`mail to an unregistered address visible in receiving.list  : ${sawCatchall}`);
  console.log(`received emails total                                      : ${after.total}`);

  const inboxAfter = await resend.inboxes.get(inboxId ?? INBOX_ADDRESS);
  if (inboxAfter.error) {
    console.log(`inboxes.get after sending failed: ${inboxAfter.error.name} — ${inboxAfter.error.message}`);
  } else {
    console.log(`inbox state after sending                                  : unread=${inboxAfter.data.unread} last_received=${inboxAfter.data.last_received ?? 'null'}`);
  }

  console.log('');
  console.log('--- interpretation');
  if (sawInbox) {
    console.log('Inbox mail is ALSO visible to receiving.list: ADR-0001 holds — one place sees everything.');
  } else {
    console.log('Inbox mail is NOT visible to receiving.list: the ADR-0001 risk is REAL.');
    console.log('A-11 empty-state copy must state plainly that Resend Inboxes are not shown.');
  }
  if (!sawCatchall) {
    console.log('WARNING: mail to an unregistered address did not reach receiving.list at all.');
  }
} finally {
  // ---- 4. always clean up ---------------------------------------------------
  const removed = await resend.inboxes.remove(inboxId ?? INBOX_ADDRESS);
  deleted = !removed.error;
  if (removed.error) {
    console.log(`\ninbox removal FAILED: ${removed.error.name} — ${removed.error.message}`);
    console.log('=> a probe Inbox may still exist on the account and must be removed by hand.');
  } else {
    console.log(`\ninbox removed                   : deleted=${removed.data?.deleted ?? '(unknown)'}`);
  }
}

if (deleted) {
  const final = await subjectsVisible();
  console.log(`received emails after removal   : ${final.total}`);
  const stillInbox = await waitFor('inbox', 10_000);
  console.log(`Inbox-address mail still listed : ${stillInbox}`);
}
