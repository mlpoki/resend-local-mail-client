/**
 * Issue 01 · deliver the receiving samples.
 *
 * Mails this script can produce on its own (Resend send API):
 *   1. an attachment sample — one inline image (cid) + one regular text attachment;
 *   2. a plain sample — so the list reaches 3 items and the `after` cursor can be exercised.
 *
 * Mails it cannot produce: a *reply*. Resend forbids setting `In-Reply-To` /
 * `References` on send (422), so the reply-shaped sample has to come from a real
 * mail client. This script therefore also sends a kickoff mail to the address
 * that sent the first real sample; replying to that mail in Gmail produces the
 * header trio.
 *
 * Addresses are never printed; only lengths and subjects' shape.
 *
 * Exit codes: 0 = all sends accepted, 1 = a send failed, 2 = no key.
 *
 * Usage: pnpm exec tsx spikes/deliver-samples.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const KEY = requireApiKey();
const resend = new Resend(KEY);

const DOMAIN = process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia';
const FROM = `probe@${DOMAIN}`;

/** 1×1 transparent PNG — small, valid, and obviously an inline image. */
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function toBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

async function send(label: string, payload: Parameters<typeof resend.emails.send>[0]): Promise<boolean> {
  const result = await resend.emails.send(payload);
  if (result.error) {
    console.error(`${label} FAILED: ${result.error.name} — ${result.error.message}`);
    return false;
  }
  console.log(`${label} accepted: id=${result.data?.id ?? '(none)'}`);
  return true;
}

let ok = true;

// ---- 1. attachment sample (inline image + regular attachment) ---------------
ok =
  (await send('attachment sample', {
    from: FROM,
    to: `attach-probe@${DOMAIN}`,
    subject: '[spike] attachment sample',
    html: [
      '<p>attachment sample — one inline image below, one text file attached.</p>',
      '<p><img src="cid:sample-inline-image" alt="inline"></p>',
    ].join('\n'),
    text: 'attachment sample — one inline image, one text file attached.',
    attachments: [
      {
        filename: 'sample-inline-image.png',
        content: PNG_1PX,
        contentType: 'image/png',
        contentId: 'sample-inline-image',
      },
      {
        filename: 'sample-attachment.txt',
        content: toBase64('attachment fixture for V-001'),
        contentType: 'text/plain',
      },
    ],
  })) && ok;

// ---- 2. plain sample (makes the list long enough for the after cursor) ------
ok =
  (await send('plain sample', {
    from: FROM,
    to: `plain-probe@${DOMAIN}`,
    subject: '[spike] plain sample',
    text: 'plain fixture for pagination',
  })) && ok;

// ---- 3. kickoff mail for the human reply -----------------------------------
const listed = await resend.emails.receiving.list({ limit: 20 });
if (listed.error) {
  console.error(`receiving.list failed: ${listed.error.name} — ${listed.error.message}`);
  process.exit(1);
}
const firstInbound = listed.data.data[0];
let replyTo: string | null = null;
if (firstInbound) {
  const detail = await resend.emails.receiving.get(firstInbound.id);
  if (!detail.error) {
    const match = /<([^<>\s]+@[^<>\s]+)>|([^<>"\s]+@[^<>"\s]+)/.exec(detail.data.from);
    replyTo = (match?.[1] ?? match?.[2] ?? null)?.trim() ?? null;
  }
}

if (!replyTo) {
  console.log('kickoff skipped: could not read a sender address from the existing sample');
  console.log('fallback: reply to any mail you previously sent to a Catch-all address, and let it land there');
} else {
  const kickoff = await send('reply kickoff', {
    from: FROM,
    to: replyTo,
    subject: '[spike] reply to this mail to produce the In-Reply-To sample',
    text: [
      'This mail exists only to give you a message to reply to.',
      '',
      'Hit Reply (not Forward) in your mail client and send it unchanged.',
      'The reply comes back to the Catch-all address and carries In-Reply-To / References,',
      'which is exactly what V-003 needs to measure.',
    ].join('\n'),
  });
  ok = kickoff && ok;
  console.log(`kickoff sent to the original sender (address length ${replyTo.length}, not printed)`);
}

process.exit(ok ? 0 : 1);
