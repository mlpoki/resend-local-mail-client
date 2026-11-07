/**
 * Does a disabled receiving capability still report the Receiving MX?
 *
 * Issue 05's checklist says: with `capabilities.receiving === 'disabled'` the
 * page must show "the MX record you need" plus "go enable it in Resend". The
 * first probe showed a *freshly created* domain carries no Receiving record at
 * all, which would make that copy impossible to satisfy honestly.
 *
 * This probe closes the gap: enable receiving on a throwaway domain, read the
 * record, then disable it again and read once more. If the record survives the
 * disable, the page really can print the MX; if it vanishes, the page must
 * explain that the record appears once receiving is switched on.
 *
 * Usage: pnpm exec tsx spikes/domain-receiving-toggle.ts
 */
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const suffix = randomUUID().slice(0, 8);
const probeName = `probe-toggle-${suffix}.mlpoclose.asia`;

const created = await resend.domains.create({
  name: probeName,
  capabilities: { sending: 'enabled', receiving: 'disabled' },
});
if (created.error) {
  console.error('create failed:', created.error.message);
  process.exit(1);
}
const id = created.data.id;

type Record0 = (typeof created.data.records)[number];

function report(label: string, status: string, records: ReadonlyArray<Record0>) {
  const receiving = records.filter((record) => record.record === 'Receiving');
  console.log(`\n${label}`);
  console.log(`  status=${status} records=${records.length} Receiving=${receiving.length}`);
  for (const record of receiving) {
    const priority = 'priority' in record ? ` priority=${String(record.priority)}` : '';
    console.log(`  - name=${record.name} value=${record.value}${priority} status=${record.status}`);
  }
}

try {
  const fresh = await resend.domains.get(id);
  if (fresh.error) throw new Error(fresh.error.message);
  report('after create (receiving disabled)', fresh.data.status, fresh.data.records);

  // Same call the issue-01 spike used to switch receiving on.
  const enabled = await resend.domains.update({ id, capabilities: { receiving: 'enabled' } });
  if (enabled.error) {
    console.error('update(enabled) failed:', enabled.error.message);
  } else {
    const afterEnable = await resend.domains.get(id);
    if (!afterEnable.error) {
      report('after enabling receiving', afterEnable.data.status, afterEnable.data.records);
    }
  }

  // Now switch it back off: does the MX survive?
  const disabled = await resend.domains.update({ id, capabilities: { receiving: 'disabled' } });
  if (disabled.error) {
    console.error('update(disabled) failed:', disabled.error.message);
  } else {
    const afterDisable = await resend.domains.get(id);
    if (!afterDisable.error) {
      report('after disabling receiving again', afterDisable.data.status, afterDisable.data.records);
      const kept = afterDisable.data.records.filter((record) => record.record === 'Receiving');
      console.log(
        kept.length > 0
          ? '\nVERDICT: the Receiving MX survives being disabled — the page can print it.'
          : '\nVERDICT: the Receiving MX disappears when disabled — the page cannot print a host.',
      );
    }
  }
} finally {
  const removed = await resend.domains.remove(id);
  if (removed.error) {
    console.error('CLEANUP FAILED — remove this domain by hand:', removed.error.message);
  } else {
    console.log('\ncleaned up');
  }
}
