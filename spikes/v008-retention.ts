/**
 * V-008 · Server-side retention: how long do signed download URLs and received
 * emails stay retrievable?
 *
 * The spec only needs this to pick the wording for "unsaved attachment can no
 * longer be fetched". So the measured facts are:
 *   1. how far in the future `expires_at` sits (attachment and raw), and whether
 *      that horizon is stable across calls;
 *   2. whether the same signed URL can be fetched twice (single-use or reusable);
 *   3. whether a *fresh* URL can be minted later (i.e. the copy is "re-request",
 *      not "gone");
 *   4. for the oldest sample on the account, whether its raw URL still works —
 *      a lower bound on how long a received email is retained.
 *
 * It never stores or prints attachment content — status, content-type and byte
 * count only.
 *
 * Exit codes: 0 = measured, 1 = API error, 2 = no key.
 *
 * Usage: pnpm exec tsx spikes/v008-retention.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const KEY = requireApiKey();
const resend = new Resend(KEY);

interface Probe {
  status: number | 'error';
  contentType: string;
  bytes: number;
  error?: string;
}

async function headGet(url: string): Promise<Probe> {
  try {
    const response = await fetch(url, { redirect: 'follow' });
    const buffer = await response.arrayBuffer();
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '(none)',
      bytes: buffer.byteLength,
    };
  } catch (error) {
    return { status: 'error', contentType: '(none)', bytes: 0, error: String(error) };
  }
}

function horizonSeconds(expiresAt: string): number {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return Number.NaN;
  return Math.round((expiry - Date.now()) / 1000);
}

const list = await resend.emails.receiving.list({ limit: 20 });
if (list.error) {
  console.error(`list failed: ${list.error.name} — ${list.error.message}`);
  process.exit(1);
}
if (list.data.data.length === 0) {
  console.error('no received email on the account: nothing to measure');
  process.exit(1);
}

const withAttachment = list.data.data.find((item) => (item.attachments?.length ?? 0) > 0);
const oldest = list.data.data.at(-1);

console.log(`resend 6.37.0 | samples available: ${list.data.data.length}`);
console.log('');

// ---- 1. attachment signed URL ------------------------------------------------
if (!withAttachment) {
  console.log('no sample with an attachment: attachment URL checks skipped');
} else {
  const attachments = await resend.emails.receiving.attachments.list({ emailId: withAttachment.id });
  if (attachments.error) {
    console.error(`attachments.list failed: ${attachments.error.name} — ${attachments.error.message}`);
    process.exit(1);
  }
  const first = attachments.data.data[0];
  if (!first) {
    console.log('attachment list is empty: skipped');
  } else {
    console.log('--- attachment signed URL');
    console.log(`expires_at horizon : ${horizonSeconds(first.expires_at)} s`);
    console.log(`declared size      : ${first.size} B`);

    const firstFetch = await headGet(first.download_url);
    console.log(`fetch #1           : status=${firstFetch.status} type=${firstFetch.contentType} bytes=${firstFetch.bytes}${firstFetch.error ? ` (${firstFetch.error})` : ''}`);
    console.log(`bytes match size   : ${firstFetch.bytes === first.size}`);

    const secondFetch = await headGet(first.download_url);
    console.log(`fetch #2 same URL  : status=${secondFetch.status} bytes=${secondFetch.bytes}`);
    console.log(`URL is reusable    : ${secondFetch.status === 200 && secondFetch.bytes === firstFetch.bytes}`);

    const reMint = await resend.emails.receiving.attachments.list({ emailId: withAttachment.id });
    if (reMint.error) {
      console.log(`re-mint failed: ${reMint.error.name} — ${reMint.error.message}`);
    } else {
      const again = reMint.data.data[0];
      if (!again) {
        console.log('re-mint returned an empty list');
      } else {
        const delta = horizonSeconds(again.expires_at) - horizonSeconds(first.expires_at);
        console.log(`re-mint horizon    : ${horizonSeconds(again.expires_at)} s (delta ${delta} s)`);
        console.log(`URL changes        : ${again.download_url !== first.download_url}`);
        console.log(`=> a fresh URL can be minted on demand: ${horizonSeconds(again.expires_at) > 0}`);
      }
    }
  }
}

// ---- 2. raw EML signed URL ---------------------------------------------------
const detail = await resend.emails.receiving.get(withAttachment?.id ?? list.data.data[0]!.id);
if (detail.error) {
  console.error(`get failed: ${detail.error.name} — ${detail.error.message}`);
  process.exit(1);
}
console.log('');
console.log('--- raw EML signed URL (newest sample)');
const raw = detail.data.raw;
if (!raw) {
  console.log('raw is absent on this sample: skipped');
} else {
  console.log(`expires_at horizon : ${horizonSeconds(raw.expires_at)} s`);
  const rawFetch = await headGet(raw.download_url);
  console.log(`fetch              : status=${rawFetch.status} type=${rawFetch.contentType} bytes=${rawFetch.bytes}`);
}

// ---- 3. retention lower bound from the oldest sample --------------------------
console.log('');
console.log('--- retention lower bound');
if (!oldest) {
  console.log('no oldest sample: skipped');
} else {
  const ageHours = (Date.now() - Date.parse(oldest.created_at)) / 3_600_000;
  console.log(`oldest sample age  : ${ageHours.toFixed(1)} h`);

  const oldDetail = await resend.emails.receiving.get(oldest.id);
  if (oldDetail.error) {
    console.log(`get on the oldest sample failed: ${oldDetail.error.name} — ${oldDetail.error.message}`);
  } else {
    const oldRaw = oldDetail.data.raw;
    if (!oldRaw) {
      console.log('oldest sample has no raw URL: skipped');
    } else {
      const oldHorizon = horizonSeconds(oldRaw.expires_at);
      console.log(`its raw horizon    : ${oldHorizon} s (freshly signed just now: ${oldHorizon > 0})`);
      const oldFetch = await headGet(oldRaw.download_url);
      console.log(`its raw fetch      : status=${oldFetch.status} bytes=${oldFetch.bytes}`);
      console.log(`=> received email still retrievable after ${ageHours.toFixed(1)} h: ${oldFetch.status === 200}`);
    }
  }
}

console.log('');
console.log('--- what is NOT measured here');
console.log('hard server-side retention (the point where emails stop being listable) needs a wait of days.');
console.log('this run only bounds it from below by the age of the oldest sample.');
