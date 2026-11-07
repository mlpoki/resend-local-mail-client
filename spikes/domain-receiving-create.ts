/**
 * Control probe for issue 05: create a domain with receiving already enabled.
 *
 * The first probe showed that a domain created with `receiving: 'disabled'`
 * carries no `record: 'Receiving'` entry, so there is no MX host name to show
 * until the capability is switched on. This probe answers the follow-up: does
 * the *create* response already contain the Receiving MX when it is requested
 * up front, and what does the record look like?
 *
 * A throwaway subdomain is created and removed again. DNS records are public
 * data; the API key never leaves process.env.
 *
 * Usage: pnpm exec tsx spikes/domain-receiving-create.ts
 */
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const suffix = randomUUID().slice(0, 8);
const probeName = `probe-rx-${suffix}.mlpoclose.asia`;

const created = await resend.domains.create({
  name: probeName,
  capabilities: { sending: 'enabled', receiving: 'enabled' },
});

if (created.error) {
  console.error('domains.create failed:', created.error.name, '-', created.error.message);
  process.exit(1);
}

const id = created.data.id;

type SdkRecord = Awaited<ReturnType<typeof resend.domains.get>> extends { data: infer D }
  ? D extends { records: infer R }
    ? R
    : never
  : never;

const describe = (label: string, records: SdkRecord) => {
  console.log(`\n${label}: ${records.length} records`);
  for (const record of records) {
    const priority = 'priority' in record ? ` priority=${String(record.priority)}` : '';
    console.log(`  - record=${String(record.record)} type=${String(record.type)} status=${String(record.status)}${priority}`);
    console.log(`    name=${String(record.name)}`);
    if (String(record.type) === 'MX') console.log(`    value=${String(record.value)}`);
  }
};

try {
  console.log(`created ${probeName} (${id})`);
  console.log(
    `capabilities sending=${created.data.capabilities.sending} receiving=${created.data.capabilities.receiving} status=${created.data.status}`,
  );
  describe('create response', created.data.records);

  const detail = await resend.domains.get(id);
  if (detail.error) {
    console.error('domains.get failed:', detail.error.name, '-', detail.error.message);
  } else {
    describe('domains.get', detail.data.records);
    const receiving = detail.data.records.filter((record) => record.record === 'Receiving');
    console.log(`\nReceiving records: ${receiving.length}`);
  }
} finally {
  const removedResponse = await resend.domains.remove(id);
  if (removedResponse.error) {
    console.error('CLEANUP FAILED — remove this domain by hand:', removedResponse.error.message);
  } else {
    console.log('\ncleaned up');
  }
}
