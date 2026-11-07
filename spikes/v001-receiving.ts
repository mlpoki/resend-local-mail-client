/**
 * S-01 / V-001 · Receiving API shape measurement.
 *
 * Walks list → get → attachments against the real API and prints shapes only:
 * field names, kinds, lengths. Bodies, addresses, signed URLs and the key never
 * appear in the output or in the saved report.
 *
 * Exit codes: 0 = measured, 1 = API error, 2 = no key, 3 = no sample mail yet
 * (list is empty, so get/attachments could not be measured).
 *
 * Usage: pnpm spike:v001
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resend } from 'resend';
import {
  analyzeHeaders,
  findSecrets,
  renderShape,
  repoRoot,
  requireApiKey,
  shapeOf,
  type HeaderAnalysis,
  type Shape,
} from './lib';

const SDK_VERSION = '6.37.0';
const KEY = requireApiKey();
const resend = new Resend(KEY);

const listFields = [
  'object', 'id', 'to', 'from', 'created_at', 'subject', 'bcc', 'cc',
  'reply_to', 'received_for', 'message_id', 'attachments', 'html', 'text', 'headers', 'raw',
] as const;

/** Which of the documented fields are actually present on this object. */
function fieldPresence(value: unknown, fields: readonly string[]): Record<string, boolean> {
  const obj = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(fields.map((field) => [field, field in obj]));
}

function presentList(presence: Record<string, boolean>): string {
  const on = Object.entries(presence).filter(([, v]) => v).map(([k]) => k);
  const off = Object.entries(presence).filter(([, v]) => !v).map(([k]) => k);
  return `present: ${on.join(', ')}${off.length ? `\nmissing: ${off.join(', ')}` : ''}`;
}

const report: Record<string, unknown> = {
  sdk: SDK_VERSION,
  node: process.version,
  ranAt: new Date().toISOString(),
};

console.log(`resend ${SDK_VERSION} | node ${process.version} | ${report.ranAt as string}`);
console.log('');

// ---- 1. list ----------------------------------------------------------------
console.log('--- 1. emails.receiving.list({ limit: 20 })');
const first = await resend.emails.receiving.list({ limit: 20 });
if (first.error) {
  console.error(`list failed: ${first.error.name} — ${first.error.message}`);
  process.exit(1);
}
const page = first.data;
console.log(`object=${page.object} has_more=${page.has_more} data=${page.data.length}`);
report['listTopLevel'] = { object: page.object, hasMore: page.has_more, count: page.data.length };

if (page.data.length === 0) {
  console.log('list is empty: no sample mail has reached the receiving domain yet.');
  console.log(presentList({}));
  const outDir = join(repoRoot, '.spike-out');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'v001-receiving.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.exit(3);
}

const sample = page.data.find((item) => (item.attachments?.length ?? 0) > 0) ?? page.data[0];
if (!sample) {
  console.error('unreachable: non-empty list without a first item');
  process.exit(1);
}
const hasAttachments = (sample.attachments?.length ?? 0) > 0;
console.log(`sample id: ${sample.id} (attachments: ${sample.attachments?.length ?? 0}${hasAttachments ? ', measured' : ', none in this sample'})`);
console.log(`list item shape:\n${renderShape(shapeOf(sample))}`);
const listPresence = fieldPresence(sample, listFields);
console.log(presentList(listPresence));
report['listItem'] = { shape: shapeOf(sample), presence: listPresence, id: sample.id, attachmentCount: sample.attachments?.length ?? 0 };

// ---- 2. pagination ---------------------------------------------------------
console.log('\n--- 2. pagination: has_more / after');
const small = await resend.emails.receiving.list({ limit: 2 });
if (small.error) {
  console.error(`pagination probe failed: ${small.error.name} — ${small.error.message}`);
  process.exit(1);
}
const smallPage = small.data;
console.log(`limit=2 -> data=${smallPage.data.length} has_more=${smallPage.has_more}`);
const pagination: Record<string, unknown> = {
  limit2Count: smallPage.data.length,
  limit2HasMore: smallPage.has_more,
};
const lastId = smallPage.data.at(-1)?.id;
if (smallPage.has_more && lastId) {
  const next = await resend.emails.receiving.list({ limit: 2, after: lastId });
  if (next.error) {
    console.error(`after probe failed: ${next.error.name} — ${next.error.message}`);
    pagination['afterError'] = `${next.error.name}: ${next.error.message}`;
  } else {
    const ids = next.data.data.map((item) => item.id);
    console.log(`after=<last id of page 1> -> data=${ids.length} has_more=${next.data.has_more}`);
    console.log(`cursor item repeated on next page: ${ids.includes(lastId)}`);
    pagination['afterRepeatsCursor'] = ids.includes(lastId);
    pagination['afterCount'] = ids.length;
  }
} else {
  console.log('not enough mail to exercise the after cursor (needs > 2 items or has_more=true)');
  pagination['afterSkipped'] = true;
}
report['pagination'] = pagination;

// ---- 3. get ----------------------------------------------------------------
console.log('\n--- 3. emails.receiving.get(id)');
const detail = await resend.emails.receiving.get(sample.id);
if (detail.error) {
  console.error(`get failed: ${detail.error.name} — ${detail.error.message}`);
  process.exit(1);
}
const email = detail.data;
console.log(`detail shape:\n${renderShape(shapeOf(email))}`);
const detailPresence = fieldPresence(email, listFields);
console.log(presentList(detailPresence));

const headers: HeaderAnalysis = analyzeHeaders(email.headers as Record<string, unknown> | null);
console.log(`headers: count=${headers.entryCount} keyForm=${headers.keyForm} valueKinds=${JSON.stringify(headers.valueKinds)}`);
console.log(`header keys: ${headers.keyNames.join(', ') || '(none)'}`);
console.log(`top-level message_id present: ${typeof email.message_id === 'string'}`);
console.log(`html length: ${typeof email.html === 'string' ? email.html.length : 0}`);
console.log(`text length: ${typeof email.text === 'string' ? email.text.length : 0}`);
console.log(`embedded attachments: ${email.attachments?.length ?? 0}`);

// html_format behaviour (inline images): counts only, never the body.
const cidForm = await resend.emails.receiving.get(sample.id, { html_format: 'cid' });
if (cidForm.error) {
  console.log(`html_format='cid' failed: ${cidForm.error.name} — ${cidForm.error.message}`);
} else {
  const html = cidForm.data.html ?? '';
  console.log(`html_format='cid' -> cid: refs=${(html.match(/cid:/g) ?? []).length} data: refs=${(html.match(/data:/g) ?? []).length}`);
  report['htmlFormatCid'] = {
    cidRefs: (html.match(/cid:/g) ?? []).length,
    dataRefs: (html.match(/data:/g) ?? []).length,
  };
}

report['detail'] = {
  shape: shapeOf(email),
  presence: detailPresence,
  headers: {
    entryCount: headers.entryCount,
    keyForm: headers.keyForm,
    keyNames: headers.keyNames,
    present: headers.present,
    valueKinds: headers.valueKinds,
  },
  topLevelMessageId: typeof email.message_id === 'string',
  htmlLength: typeof email.html === 'string' ? email.html.length : 0,
  embeddedAttachments: email.attachments?.length ?? 0,
};

// ---- 4. attachments --------------------------------------------------------
console.log('\n--- 4. emails.receiving.attachments');
const attachmentList = await resend.emails.receiving.attachments.list({ emailId: sample.id });
if (attachmentList.error) {
  console.error(`attachments.list failed: ${attachmentList.error.name} — ${attachmentList.error.message}`);
  process.exit(1);
}
const signed = attachmentList.data;
console.log(`object=${signed.object} has_more=${signed.has_more} data=${signed.data.length}`);
const embeddedIds = new Set((email.attachments ?? []).map((item) => item.id));
const endpointIds = new Set(signed.data.map((item) => item.id));
console.log(`embedded ids === endpoint ids: ${[...embeddedIds].join(',') === [...endpointIds].join(',')}`);

if (signed.data.length > 0) {
  console.log('endpoint rows (content_type / disposition / content_id / size):');
  for (const item of signed.data) {
    console.log(
      `  - ${item.content_type}  disposition=${item.content_disposition}  content_id=${(item as { content_id?: string }).content_id ?? '(none)'}  size=${item.size}`,
    );
  }
  console.log('embedded rows (content_type / disposition / content_id / size):');
  for (const item of email.attachments ?? []) {
    console.log(
      `  - ${item.content_type}  disposition=${item.content_disposition ?? 'null'}  content_id=${item.content_id ?? '(none)'}  size=${item.size}  filename=${item.filename === null ? 'null' : `string(${item.filename.length})`}`,
    );
  }
  report['attachmentRows'] = {
    endpoint: signed.data.map((item) => ({
      contentType: item.content_type,
      disposition: item.content_disposition,
      hasContentId: Boolean((item as { content_id?: string }).content_id),
      size: item.size,
    })),
    embedded: (email.attachments ?? []).map((item) => ({
      contentType: item.content_type,
      disposition: item.content_disposition,
      hasContentId: Boolean(item.content_id),
      filenameIsNull: item.filename === null,
      size: item.size,
    })),
  };

  const firstAttachment = signed.data[0];
  if (firstAttachment) {
    console.log(`list shape:\n${renderShape(shapeOf(firstAttachment))}`);
    console.log(`content_disposition: ${firstAttachment.content_disposition}`);

    const got = await resend.emails.receiving.attachments.get({ emailId: sample.id, id: firstAttachment.id });
    if (got.error) {
      console.log(`attachments.get failed: ${got.error.name} — ${got.error.message}`);
    } else {
      console.log(`get shape:\n${renderShape(shapeOf(got.data))}`);
      console.log(`expires_at present: ${typeof got.data.expires_at === 'string'}`);
      report['attachment'] = {
        listShape: shapeOf(firstAttachment),
        getShape: shapeOf(got.data),
        contentDisposition: firstAttachment.content_disposition,
        expiresAtPresent: typeof got.data.expires_at === 'string',
      };
    }
  }
} else {
  console.log('no attachment on this sample: the attachments step was not measured');
  report['attachment'] = { skipped: true };
}
report['embeddedVsEndpointIdsMatch'] = [...embeddedIds].join(',') === [...endpointIds].join(',');

// ---- report -------------------------------------------------------------------
const serialised = `${JSON.stringify(report, null, 2)}\n`;
const leaked = findSecrets(serialised, [KEY]);
if (leaked.length > 0) {
  console.error('refusing to write report: it contains the API key');
  process.exit(1);
}
const outDir = join(repoRoot, '.spike-out');
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, 'v001-receiving.json');
writeFileSync(outPath, serialised);
console.log(`\nreport written: ${outPath}`);
