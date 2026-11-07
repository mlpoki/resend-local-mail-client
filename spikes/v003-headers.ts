/**
 * S-02 / V-003 · Is Message-ID / In-Reply-To / References reachable? (high risk)
 *
 * Reads up to five of the newest received emails, characterises `headers`
 * (key names and value kinds only, never values), cross-checks the SDK's
 * top-level `message_id` field against the Message-ID header, and prints the
 * decision table that gates B-04 (threading) and C-05 (reply headers).
 *
 * Exit codes: 0 = measured, 1 = API error, 2 = no key, 3 = no sample mail yet.
 *
 * Usage: pnpm spike:v003
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resend } from 'resend';
import {
  analyzeHeaders,
  decideHeaderAvailability,
  findSecrets,
  repoRoot,
  requireApiKey,
  type HeaderAnalysis,
} from './lib';

const SDK_VERSION = '6.37.0';
const SAMPLE_LIMIT = 10;
const KEY = requireApiKey();
const resend = new Resend(KEY);

/** Strip angle brackets, trim, lowercase — comparison only, never printed. */
function normalizeMessageId(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/^</, '').replace(/>$/, '').toLowerCase();
}

function headerValue(headers: Record<string, unknown> | null, name: string): string {
  if (!headers) return '';
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof entry?.[1] === 'string' ? entry[1] : '';
}

const report: Record<string, unknown> = {
  sdk: SDK_VERSION,
  node: process.version,
  ranAt: new Date().toISOString(),
};

const list = await resend.emails.receiving.list({ limit: SAMPLE_LIMIT });
if (list.error) {
  console.error(`list failed: ${list.error.name} — ${list.error.message}`);
  process.exit(1);
}
const ids = list.data.data.map((item) => item.id);
console.log(`resend ${SDK_VERSION} | samples: ${ids.length}`);
console.log('');

if (ids.length === 0) {
  console.log('list is empty: no sample mail yet, nothing to inspect.');
  const outDir = join(repoRoot, '.spike-out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'v003-headers.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.exit(3);
}

const perEmail: Array<Record<string, unknown>> = [];
let newestAnalysis: HeaderAnalysis | null = null;
let newestHasTopLevelId = false;
let newestMessageIdMatchesHeader = false;

for (const id of ids) {
  const detail = await resend.emails.receiving.get(id);
  if (detail.error) {
    console.error(`get(${id}) failed: ${detail.error.name} — ${detail.error.message}`);
    process.exit(1);
  }
  const email = detail.data;
  const headers = email.headers as Record<string, unknown> | null;
  const analysis = analyzeHeaders(headers);
  const hasTopLevelId = typeof email.message_id === 'string' && email.message_id.trim() !== '';
  const verdict = decideHeaderAvailability(analysis, hasTopLevelId);
  const messageIdHeader = headerValue(headers, 'message-id');
  const matches = hasTopLevelId && normalizeMessageId(messageIdHeader) === normalizeMessageId(email.message_id);

  if (newestAnalysis === null) {
    newestAnalysis = analysis;
    newestHasTopLevelId = hasTopLevelId;
    newestMessageIdMatchesHeader = matches;
  }

  console.log(`== ${id}`);
  console.log(`   headers === null      : ${headers === null}`);
  console.log(`   header entries        : ${analysis.entryCount}`);
  console.log(`   key form              : ${analysis.keyForm}`);
  console.log(`   keys                  : ${analysis.keyNames.join(', ') || '(none)'}`);
  console.log(`   message-id  in headers: ${analysis.present['message-id']} (value kind: ${analysis.valueKinds['message-id']})`);
  console.log(`   in-reply-to in headers: ${analysis.present['in-reply-to']} (value kind: ${analysis.valueKinds['in-reply-to']})`);
  console.log(`   references  in headers: ${analysis.present['references']} (value kind: ${analysis.valueKinds['references']})`);
  console.log(`   top-level message_id  : ${hasTopLevelId}`);
  console.log(`   top-level === header  : ${matches}`);
  console.log('');

  perEmail.push({
    id,
    headersNull: headers === null,
    entryCount: analysis.entryCount,
    keyForm: analysis.keyForm,
    keyNames: analysis.keyNames,
    present: analysis.present,
    valueKinds: analysis.valueKinds,
    hasTopLevelMessageId: hasTopLevelId,
    topLevelMatchesHeader: matches,
    verdict,
  });
}

report['samples'] = perEmail;

// ---- decision table ---------------------------------------------------------
const analysis = newestAnalysis ?? analyzeHeaders(null);
const hasTopLevelId = newestHasTopLevelId;
const verdict = decideHeaderAvailability(analysis, hasTopLevelId);

function score(key: 'message-id' | 'in-reply-to' | 'references'): string {
  if (analysis.present[key]) return 'available';
  if (key === 'message-id' && hasTopLevelId) return 'partial (message_id field only)';
  return 'unavailable';
}

console.log('--- V-003 decision table (newest message)');
console.log(`Message-ID   : ${score('message-id')}`);
console.log(`In-Reply-To  : ${score('in-reply-to')}`);
console.log(`References   : ${score('references')}`);
console.log(`value kinds  : ${JSON.stringify(analysis.valueKinds)}`);
console.log(`key form     : ${analysis.keyForm} (${analysis.entryCount} entries)`);
console.log(`Message-ID header === top-level message_id: ${newestMessageIdMatchesHeader}`);
console.log('');
console.log(`VERDICT: ${verdict.verdict}`);
console.log(`  threading rule   : ${verdict.threadingRule}`);
console.log(`  reply headers    : ${verdict.replyHeadersRule}`);
console.log(`  canThreadInbound : ${verdict.canThreadInbound}`);
console.log(`  canWriteReplyHdrs: ${verdict.canWriteReplyHeaders}`);
for (const reason of verdict.reasons) console.log(`  - ${reason}`);

report['decision'] = { table: { 'message-id': score('message-id'), 'in-reply-to': score('in-reply-to'), references: score('references') }, verdict };

const serialised = `${JSON.stringify(report, null, 2)}\n`;
const leaked = findSecrets(serialised, [KEY]);
if (leaked.length > 0) {
  console.error('refusing to write report: it contains the API key');
  process.exit(1);
}
const outDir = join(repoRoot, '.spike-out');
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, 'v003-headers.json');
writeFileSync(outPath, serialised);
console.log(`\nreport written: ${outPath}`);
