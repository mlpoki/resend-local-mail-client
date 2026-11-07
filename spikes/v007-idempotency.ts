/**
 * V-007 · Idempotency-Key support scope.
 *
 * Question the spec asks: which operations actually honour `Idempotency-Key`, and
 * does replaying a key return the original message id (so a timed-out send can be
 * retried without duplicating) or create a second message?
 *
 * The type definitions claim `IdempotentRequest` on: emails.send/create, batch,
 * receiving.forward, inbox drafts, inbox thread forward/reply. Only the plain
 * send path is exercised here — the others would mutate state this spike does not
 * own. The static surface is reported from the SDK types, the runtime behaviour
 * from the send path.
 *
 * Exit codes: 0 = measured, 1 = an expectation was violated, 2 = no key.
 *
 * Usage: pnpm exec tsx spikes/v007-idempotency.ts
 */
import { Resend } from 'resend';
import { requireApiKey, type Shape } from './lib';

const KEY = requireApiKey();
const resend = new Resend(KEY);
const DOMAIN = process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia';
const TO = `idempotency-probe@${DOMAIN}`;
const FROM = `probe@${DOMAIN}`;

const stamp = Date.now();
const keyA = `spike-v007-a-${stamp}`;
const keyB = `spike-v007-b-${stamp}`;

interface ProbePayload {
  from: string;
  to: string;
  subject: string;
  text: string;
}

const base: ProbePayload = {
  from: FROM,
  to: TO,
  subject: '[spike] idempotency probe',
  text: 'idempotency probe',
};

function report(label: string, outcome: string): void {
  console.log(`${label.padEnd(46)} ${outcome}`);
}

let violations = 0;
function expect(label: string, condition: boolean, detail: string): void {
  report(label, `${condition ? 'OK' : 'VIOLATED'} — ${detail}`);
  if (!condition) violations += 1;
}

async function sendId(extra: { idempotencyKey?: string }, payload = base): Promise<string> {
  const result = await resend.emails.send(payload, extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {});
  if (result.error) return `error:${result.error.name}`;
  return result.data?.id ?? 'no-id';
}

console.log(`resend ${'6.37.0'} | idempotency scope probe`);
console.log('');

console.log('--- static surface (from SDK 6.37.0 type definitions)');
for (const line of [
  'emails.send / emails.create   : IdempotentRequest  (exercised below)',
  'emails.batch (CreateBatch)    : IdempotentRequest  (not exercised: mutates nothing, but out of scope)',
  'receiving.forward             : IdempotentRequest  (not exercised: sends mail on our behalf)',
  'inbox drafts / thread reply   : IdempotentRequest  (not exercised: V1 does not use Inboxes)',
]) {
  console.log(`  ${line}`);
}
console.log('');

console.log('--- runtime behaviour on emails.send');
const first = await sendId({ idempotencyKey: keyA });
report('send #1 with key A', first);

const replay = await sendId({ idempotencyKey: keyA });
report('send #2, same payload, same key A', replay);
expect('replay returns the original message id', replay === first && !first.startsWith('error'), `#1=${first} #2=${replay}`);

const samePayloadOtherKey = await sendId({ idempotencyKey: keyB });
report('send #3, same payload, key B', samePayloadOtherKey);
expect('a different key creates a different message', samePayloadOtherKey !== first && !samePayloadOtherKey.startsWith('error'), `#1=${first} #3=${samePayloadOtherKey}`);

const changedPayload = await sendId(
  { idempotencyKey: keyA },
  { ...base, subject: '[spike] idempotency probe (changed payload)' },
);
report('send #4, key A reused with a different payload', changedPayload);
expect('key reuse with a changed payload is rejected', changedPayload.startsWith('error'), changedPayload);

const noKey1 = await sendId({});
const noKey2 = await sendId({});
report('send #5 / #6, no key at all', `${noKey1} / ${noKey2}`);
expect('without a key the same payload is not deduplicated', noKey1 !== noKey2 && !noKey1.startsWith('error'), `${noKey1} / ${noKey2}`);

const shapeNote: Shape = { kind: 'string', redaction: 'text', length: String(first).length };
void shapeNote;

console.log('');
console.log('--- interpretation for C-04');
if (violations === 0) {
  console.log('idempotent replay returns the same message id and does not duplicate.');
  console.log('=> a send that ends `unknown` after a timeout CAN be retried with the same key safely.');
  console.log('   (key TTL is not measured here: it needs a wait longer than one send cycle.)');
} else {
  console.log('idempotency did NOT behave as documented; C-04 must not upgrade `unknown` to auto-retry.');
}

process.exit(violations === 0 ? 0 : 1);
