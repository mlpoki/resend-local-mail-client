/**
 * Input-validation probe for issue 05: what does Resend reject, and how?
 *
 * The create form has to turn a bad domain name into an inline error. Resend
 * does that validation, not this app, so the mapping has to be built on real
 * responses rather than on a hand-rolled regex that can disagree with the API.
 *
 * No domain is created here: every case is expected to be rejected. Messages are
 * Resend's own words and contain no key material.
 *
 * Usage: pnpm exec tsx spikes/domain-name-validation.ts
 */
import { Resend } from 'resend';
import { requireApiKey } from './lib';

const resend = new Resend(requireApiKey());

const cases = [
  'not a domain',
  'no-tld',
  'https://example.com/path',
  'UPPER.Example.COM',
];

for (const name of cases) {
  const response = await resend.domains.create({
    name,
    capabilities: { sending: 'enabled', receiving: 'disabled' },
  });
  if (response.error === null) {
    // Should not happen, but if the API accepts something surprising it must be
    // cleaned up rather than left in the account.
    console.log(`ACCEPTED "${name}" -> id=${response.data.id} (removing)`);
    await resend.domains.remove(response.data.id);
    continue;
  }
  console.log(`"${name}": statusCode=${String(response.error.statusCode)} name=${response.error.name}`);
  console.log(`  message: ${response.error.message}`);
}
