/**
 * Read-only domain probe for issue 01.
 *
 * Prints every Resend domain with its verification status, capabilities, and the
 * DNS records Resend says are required. DNS records are public data, so they are
 * printed verbatim; the API key never leaves process.env.
 *
 * Usage: pnpm exec tsx spikes/check-domains.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const list = await resend.domains.list({ limit: 100 });
if (list.error) {
  console.error('domains.list failed:', list.error.name, '-', list.error.message);
  process.exit(1);
}

const domains = list.data.data;
console.log(`resend sdk: 6.37.0 | domains: ${domains.length} | has_more: ${list.data.has_more}\n`);

for (const summary of domains) {
  console.log(`== ${summary.name}  (${summary.id})`);
  console.log(`   status     : ${summary.status}`);
  console.log(`   region     : ${summary.region}`);
  console.log(`   capabilities: sending=${summary.capabilities.sending} receiving=${summary.capabilities.receiving}`);
  console.log(`   created_at : ${summary.created_at}`);

  const detail = await resend.domains.get(summary.id);
  if (detail.error) {
    console.log(`   ! domains.get failed: ${detail.error.name} - ${detail.error.message}\n`);
    continue;
  }
  console.log(`   records:`);
  for (const record of detail.data.records) {
    const priority = 'priority' in record && record.priority !== undefined ? ` priority=${record.priority}` : '';
    const routing = 'routing_policy' in record && record.routing_policy ? ` routing=${record.routing_policy}` : '';
    console.log(`     - ${record.record}  type=${record.type}  status=${record.status}${priority}${routing}`);
    console.log(`       name : ${record.name}`);
    console.log(`       value: ${record.value}`);
    if (record.ttl) console.log(`       ttl  : ${record.ttl}`);
  }
  console.log('');
}
