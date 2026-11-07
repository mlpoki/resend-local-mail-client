/**
 * Error-shape probe for issue 05: what does Resend actually say on failure?
 *
 * The domain page has to show "Resend 原文" when verification fails, and the
 * error-code mapping decides which §8 copy the user sees. Both depend on the
 * real status codes, so this measures them instead of guessing:
 *
 *   1. `domains.get` on an id that does not exist;
 *   2. `domains.create` with a name that already exists;
 *   3. `domains.verify` on a domain that has no DNS records yet;
 *   4. `domains.verify` on an id that does not exist.
 *
 * The probe creates one throwaway domain and removes it again in `finally`.
 * Messages are Resend's own words, which are safe to print: they never contain
 * the key. The key stays in process.env.
 *
 * Usage: pnpm exec tsx spikes/domain-error-shapes.ts
 */
import { randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const bogusId = '00000000-0000-4000-8000-000000000000';
const suffix = randomUUID().slice(0, 8);
const probeName = `probe-err-${suffix}.mlpoclose.asia`;

function report(label: string, response: { error: { statusCode: number | null; name: string; message: string } | null }) {
  if (response.error === null) {
    console.log(`${label}: OK (no error)`);
    return;
  }
  console.log(`${label}: statusCode=${String(response.error.statusCode)} name=${response.error.name}`);
  console.log(`  message: ${response.error.message}`);
}

// 1. unknown id
report('domains.get(bogus)', await resend.domains.get(bogusId));

// 4. verify unknown id
report('domains.verify(bogus)', await resend.domains.verify(bogusId));

const created = await resend.domains.create({
  name: probeName,
  capabilities: { sending: 'enabled', receiving: 'disabled' },
});
if (created.error) {
  console.error('setup create failed:', created.error.message);
  process.exit(1);
}
const id = created.data.id;

try {
  // 2. duplicate name
  report(
    'domains.create(duplicate)',
    await resend.domains.create({ name: probeName, capabilities: { sending: 'enabled', receiving: 'disabled' } }),
  );

  // 3. verify a domain with no DNS records added yet
  const verified = await resend.domains.verify(id);
  report('domains.verify(no records)', verified);
  if (verified.error === null) {
    const detail = await resend.domains.get(id);
    if (detail.error === null) {
      console.log(`  status after verify: ${detail.data.status}`);
      for (const record of detail.data.records) {
        console.log(`    ${record.record} ${record.type} status=${record.status}`);
      }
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
