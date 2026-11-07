/**
 * Issue 01 · verify the Receiving MX and report the domain's record state.
 *
 * Calls `domains.verify` (idempotent server-side check of the required DNS
 * records), then reads the domain back so each record's status is visible.
 *
 * Exit codes: 0 = all required records verified, 1 = still pending/failed, 2 = no key.
 *
 * Usage: pnpm exec tsx spikes/verify-domain.ts [domain-name]
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const KEY = requireApiKey();
const resend = new Resend(KEY);
const domainName = process.argv[2] ?? process.env.RECEIVING_DOMAIN_NAME ?? 'ml.mlpoclose.asia';

const listed = await resend.domains.list({ limit: 100 });
if (listed.error) {
  console.error(`domains.list failed: ${listed.error.name} — ${listed.error.message}`);
  process.exit(1);
}
const target = listed.data.data.find((domain) => domain.name === domainName);
if (!target) {
  console.error(`domain not found in account: ${domainName}`);
  process.exit(1);
}

const verified = await resend.domains.verify(target.id);
if (verified.error) {
  console.error(`domains.verify failed: ${verified.error.name} — ${verified.error.message}`);
  process.exit(1);
}
console.log(`verify requested for ${domainName} (${target.id})`);

const detail = await resend.domains.get(target.id);
if (detail.error) {
  console.error(`domains.get failed: ${detail.error.name} — ${detail.error.message}`);
  process.exit(1);
}

const domain = detail.data;
console.log(`status     : ${domain.status}`);
console.log(`capabilities: sending=${domain.capabilities.sending} receiving=${domain.capabilities.receiving}`);
console.log('records:');
let pending = 0;
for (const record of domain.records) {
  const priority = 'priority' in record && record.priority !== undefined ? ` priority=${record.priority}` : '';
  const flag = record.status === 'verified' ? 'ok ' : '!! ';
  if (record.status !== 'verified') pending += 1;
  console.log(`  ${flag}${record.record} ${record.type}${priority} status=${record.status}`);
  console.log(`      name  = ${record.name}`);
  console.log(`      value = ${record.value}`);
}

if (pending > 0 || domain.status !== 'verified') {
  console.log(`\nnot fully verified yet (${pending} record(s) pending, domain=${domain.status})`);
  process.exit(1);
}
console.log('\nall records verified, domain status = verified');
