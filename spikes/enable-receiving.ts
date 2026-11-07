/**
 * Enable the Receiving capability on one Resend domain (issue 01 prerequisite).
 *
 * Resend only returns the required MX record once `capabilities.receiving` is on,
 * so this script flips it and then reads the domain back to print that record.
 * It is idempotent: an already-enabled domain is only read, never re-patched.
 *
 * Usage:
 *   pnpm exec tsx spikes/enable-receiving.ts [domain-name]
 *   RECEIVING_DOMAIN_NAME=... pnpm exec tsx spikes/enable-receiving.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const apiKey = requireApiKey();
const domainName = process.argv[2] ?? process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia';
const resend = new Resend(apiKey);

const found = await resend.domains.list({ limit: 100 });
if (found.error) {
  console.error('domains.list failed:', found.error.name, '-', found.error.message);
  process.exit(1);
}
const target = found.data.data.find((domain) => domain.name === domainName);
if (!target) {
  console.error(`domain not found in account: ${domainName}`);
  process.exit(1);
}

console.log(`domain      : ${target.name} (${target.id})`);
console.log(`before      : status=${target.status} sending=${target.capabilities.sending} receiving=${target.capabilities.receiving}`);

if (target.capabilities.receiving !== 'enabled') {
  const patched = await resend.domains.update({
    id: target.id,
    capabilities: { receiving: 'enabled' },
  });
  if (patched.error) {
    console.error('domains.update failed:', patched.error.name, '-', patched.error.message);
    process.exit(1);
  }
  console.log('patched     : capabilities.receiving = enabled');
} else {
  console.log('patched     : skipped (already enabled)');
}

const detail = await resend.domains.get(target.id);
if (detail.error) {
  console.error('domains.get failed:', detail.error.name, '-', detail.error.message);
  process.exit(1);
}

console.log(`after       : status=${detail.data.status} sending=${detail.data.capabilities.sending} receiving=${detail.data.capabilities.receiving}`);
console.log('');
console.log('required DNS records:');
for (const record of detail.data.records) {
  const priority = 'priority' in record && record.priority !== undefined ? `priority=${record.priority}` : '';
  console.log(`  - ${record.record} ${record.type} ${priority} status=${record.status}`);
  console.log(`      name  = ${record.name}`);
  console.log(`      value = ${record.value}`);
  console.log(`      ttl   = ${record.ttl}`);
}
