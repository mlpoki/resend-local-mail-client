/**
 * What does an invalid API key look like, and how is it confused with a bad name?
 *
 * `mapDomainFailure` has to tell these apart, because they share
 * `name: 'validation_error'` and differ only by status code:
 *
 *   400  "API key is invalid"                     ← credential problem
 *   403  "… domain has been registered already."  ← name problem
 *   422  'The domain "…" is invalid.'             ← name problem
 *
 * Getting that grouping wrong tells a user with a revoked key to fix their domain
 * name. This script prints the three shapes so the grouping in
 * `docs/spikes/domain-records.md` §7 is reproducible instead of remembered.
 *
 * It uses a deliberately fake key and creates nothing, so it is safe to re-run.
 *
 * Usage: pnpm exec tsx spikes/domain-key-error-shape.ts
 */
import { Resend } from 'resend';

/** Not a real key: the point is the shape Resend answers with. */
const BOGUS_KEY = 're_INVALID_KEY_FOR_SHAPE_PROBE_0001';

const client = new Resend(BOGUS_KEY);

const calls = [
  ['list', () => client.domains.list({ limit: 10 })],
  ['get', () => client.domains.get('00000000-0000-4000-8000-000000000000')],
  ['verify', () => client.domains.verify('00000000-0000-4000-8000-000000000000')],
] as const;

for (const [label, call] of calls) {
  const response = await call();
  // The whole error object is public-safe: a rejected key never appears in it.
  console.log(`${label.padEnd(6)} ${JSON.stringify(response.error)}`);
}
