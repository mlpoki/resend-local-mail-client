/**
 * Does Resend expose the Receiving MX record before receiving is enabled?
 *
 * Issue 05 has to show "the MX record you need" when
 * `capabilities.receiving === 'disabled'`, and the repo forbids inventing DNS
 * values. So the question is factual: for a domain that has never enabled
 * receiving, does `domains.get` already list a `record: 'Receiving'` entry?
 *
 * The probe creates a throwaway subdomain, reads it back, prints the record
 * shapes (DNS records are public data), and removes the domain again. The
 * domain name carries a random suffix so a retry never collides with a leftover.
 *
 * Usage: pnpm exec tsx spikes/domain-capability-shape.ts
 */
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const suffix = randomUUID().slice(0, 8);
const probeName = `probe-${suffix}.mlpoclose.asia`;

const created = await resend.domains.create({
  name: probeName,
  capabilities: { sending: 'enabled', receiving: 'disabled' },
});

if (created.error) {
  console.error('domains.create failed:', created.error.name, '-', created.error.message);
  process.exit(1);
}

const id = created.data.id;
let removed = false;

try {
  console.log(`created ${probeName} (${id})`);
  console.log(`status=${created.data.status} region=${created.data.region}`);
  console.log(
    `capabilities sending=${created.data.capabilities.sending} receiving=${created.data.capabilities.receiving}`,
  );

  const detail = await resend.domains.get(id);
  if (detail.error) {
    console.error('domains.get failed:', detail.error.name, '-', detail.error.message);
  } else {
    console.log(`\nrecords on create response: ${created.data.records.length}`);
    for (const record of created.data.records) {
      console.log(`  - ${record.record} type=${record.type} status=${record.status} name=${record.name}`);
    }
    console.log(`records from domains.get: ${detail.data.records.length}`);
    for (const record of detail.data.records) {
      console.log(`  - ${record.record} type=${record.type} status=${record.status} name=${record.name}`);
      if (record.type === 'MX') console.log(`    value=${record.value}`);
    }
    // Count by `record === 'Receiving'`, NOT by DNS type: an SPF record is also
    // `type: 'MX'` (measured), so filtering on the type would report a receiving
    // MX that is not there — the same trap `docs/spikes/domain-records.md` records.
    const receiving = detail.data.records.filter((record) => record.record === 'Receiving');
    const mxTyped = detail.data.records.filter((record) => record.type === 'MX');
    console.log(`records with record='Receiving' while receiving is disabled: ${String(receiving.length)}`);
    console.log(`records with type='MX' (SPF included): ${mxTyped.length}`);
  }
} finally {
  const removedResponse = await resend.domains.remove(id);
  removed = removedResponse.error === null;
  if (removedResponse.error) {
    console.error('CLEANUP FAILED — remove this domain by hand:', removedResponse.error.message);
  } else {
    console.log(`\ncleaned up: removed=${String(removed)}`);
  }
}
