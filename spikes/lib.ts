/**
 * Shared helpers for the issue-01 spikes.
 *
 * Two jobs:
 *  1. load the API key from `.env.local` without adding a dotenv dependency;
 *  2. describe real API payloads by *shape only*, so nothing sensitive
 *     (addresses, bodies, signed URLs, the key) ever reaches stdout or a report.
 *
 * Everything here is pure except `applyEnvFile` / `requireApiKey`, so the
 * redaction rules are unit-tested in tests/spikes/lib.test.ts.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Redaction = 'email' | 'url' | 'data-uri' | 'message-id' | 'blob' | 'text';

export type Shape =
  | { kind: 'truncated' }
  | { kind: 'null' }
  | { kind: 'undefined' }
  | { kind: 'boolean' }
  | { kind: 'number' }
  | { kind: 'string'; redaction: Redaction; length: number }
  | { kind: 'array'; length: number; item: Shape | null }
  | { kind: 'object'; keys: Record<string, Shape> };

export type TrioKey = 'message-id' | 'in-reply-to' | 'references';
export type ValueKind = 'string' | 'array' | 'null' | 'absent';
export type HeaderKeyForm = 'lowercase' | 'mixed' | 'none';

export interface HeaderAnalysis {
  entryCount: number;
  keyForm: HeaderKeyForm;
  keyNames: string[];
  present: Record<TrioKey, boolean>;
  valueKinds: Record<TrioKey, ValueKind>;
}

export interface HeaderVerdict {
  verdict: 'available' | 'partial' | 'unavailable';
  /** How inbound replies can be attributed to a thread. */
  threadingRule: 'in-reply-to-header' | 'message-id-header' | 'resend_email_id';
  canThreadInbound: boolean;
  /** How a reply we send can carry `In-Reply-To` / `References`. */
  replyHeadersRule: 'from-headers' | 'from-message-id-field' | 'omit';
  canWriteReplyHeaders: boolean;
  reasons: string[];
}

const TRIO: TrioKey[] = ['message-id', 'in-reply-to', 'references'];
const MAX_BLOB_LENGTH = 40;

/** Parse `.env` text into a plain map. First occurrence wins; malformed lines are skipped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rawValue = match[2];
    if (key === undefined || rawValue === undefined) continue;
    if (key in out) continue;
    out[key] = rawValue.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** Load `.env.local` into `process.env` without overwriting existing variables. */
export function applyEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): void {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseEnvFile(text))) {
    if (env[key] === undefined && value !== '') env[key] = value;
  }
}

/** Repo root for `.env.local` / `.spike-out`, resolved from this file's location. */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Resolve the API key from the environment, falling back to `.env.local`.
 * Exits 2 (not a test failure) when absent so scripts never look like they passed.
 */
export function requireApiKey(env: NodeJS.ProcessEnv = process.env): string {
  applyEnvFile(join(repoRoot, '.env.local'), env);
  const key = env.RESEND_API_KEY?.trim();
  if (!key) {
    console.error('RESEND_API_KEY missing: put it in .env.local or the environment.');
    process.exit(2);
  }
  return key;
}

export function isEmailLike(value: string): boolean {
  if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)) return true;
  return /\s<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>\s*$/.test(value);
}

export function classifyString(value: string): Redaction {
  if (/^data:/i.test(value)) return 'data-uri';
  if (/^https?:\/\//i.test(value)) return 'url';
  if (/^<[^<>]+>$/.test(value) && value.includes('@')) return 'message-id';
  if (isEmailLike(value)) return 'email';
  if (value.length > MAX_BLOB_LENGTH) return 'blob';
  return 'text';
}

export function shapeOf(value: unknown, depth = 0, maxDepth = 6): Shape {
  if (depth >= maxDepth) return { kind: 'truncated' };
  if (value === null) return { kind: 'null' };
  if (value === undefined) return { kind: 'undefined' };
  if (typeof value === 'string') {
    return { kind: 'string', redaction: classifyString(value), length: value.length };
  }
  if (typeof value === 'number') return { kind: 'number' };
  if (typeof value === 'boolean') return { kind: 'boolean' };
  if (Array.isArray(value)) {
    const first = value.length > 0 ? shapeOf(value[0], depth + 1, maxDepth) : null;
    return { kind: 'array', length: value.length, item: first };
  }
  if (typeof value === 'object') {
    const keys: Record<string, Shape> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      keys[key] = shapeOf(child, depth + 1, maxDepth);
    }
    return { kind: 'object', keys };
  }
  return { kind: 'string', redaction: 'text', length: String(value).length };
}

/** Render a Shape as indented text. Contains no payload values. */
export function renderShape(shape: Shape, indent = ''): string {
  const pad = `${indent}  `;
  switch (shape.kind) {
    case 'string':
      return `${shape.kind}(${shape.length}) <${shape.redaction}>`;
    case 'array': {
      if (shape.item === null) return `${shape.kind}(${shape.length})`;
      return `${shape.kind}(${shape.length}) of ${renderShape(shape.item, indent)}`;
    }
    case 'object': {
      const lines = Object.entries(shape.keys).map(
        ([key, child]) => `${pad}${key}: ${renderShape(child, pad)}`,
      );
      return lines.length === 0 ? 'object{}' : `object{\n${lines.join('\n')}\n${indent}}`;
    }
    default:
      return shape.kind;
  }
}

function valueKindOf(raw: unknown): ValueKind {
  if (raw === undefined) return 'absent';
  if (raw === null) return 'null';
  if (Array.isArray(raw)) return 'array';
  return 'string';
}

/**
 * Characterise the threading headers without exposing their values.
 * `headers` is typed `Record<string, string> | null` by the SDK, but runtime
 * payloads are checked anyway, hence the per-key value kind.
 */
export function analyzeHeaders(headers: Record<string, unknown> | null | undefined): HeaderAnalysis {
  const entries = Object.entries(headers ?? {});
  const lowercased = new Map(entries.map(([key]) => [key.toLowerCase(), true] as const));

  const present = TRIO.reduce(
    (acc, key) => {
      const entry = entries.find(([candidate]) => candidate.toLowerCase() === key);
      const raw = entry?.[1];
      acc[key] = typeof raw === 'string' && raw.trim() !== '';
      return acc;
    },
    {} as Record<TrioKey, boolean>,
  );

  const valueKinds = TRIO.reduce(
    (acc, key) => {
      const entry = entries.find(([candidate]) => candidate.toLowerCase() === key);
      acc[key] = entry === undefined ? 'absent' : valueKindOf(entry[1]);
      return acc;
    },
    {} as Record<TrioKey, ValueKind>,
  );

  const keyNames = entries.map(([key]) => key);
  const keyForm: HeaderKeyForm =
    keyNames.length === 0 ? 'none' : keyNames.every((key) => key.toLowerCase() === key) ? 'lowercase' : 'mixed';

  return { entryCount: entries.length, keyForm, keyNames, present, valueKinds };
}

/**
 * The V-003 decision. `hasTopLevelMessageId` reflects the SDK's `message_id`
 * field on the receiving email, which may exist even when `headers` do not
 * expose the trio.
 */
export function decideHeaderAvailability(
  analysis: HeaderAnalysis,
  hasTopLevelMessageId: boolean,
): HeaderVerdict {
  const hasMessageIdHeader = analysis.present['message-id'];
  const hasReplyHeaders = analysis.present['in-reply-to'] || analysis.present['references'];
  const canWriteReplyHeaders = hasMessageIdHeader || hasTopLevelMessageId;
  const canThreadInbound = hasReplyHeaders;

  const reasons: string[] = [];
  if (hasMessageIdHeader) reasons.push('headers carry Message-ID');
  if (hasReplyHeaders) reasons.push('headers carry In-Reply-To/References');
  if (hasTopLevelMessageId && !hasMessageIdHeader) reasons.push('detail exposes message_id as a top-level field');
  if (!canThreadInbound) reasons.push('no inbound threading header: thread_id must fall back to resend_email_id');
  if (!canWriteReplyHeaders) reasons.push('no reachable Message-ID: replies must omit In-Reply-To/References');

  const verdict: HeaderVerdict['verdict'] =
    hasMessageIdHeader && hasReplyHeaders ? 'available' : canWriteReplyHeaders ? 'partial' : 'unavailable';

  const threadingRule: HeaderVerdict['threadingRule'] = hasReplyHeaders
    ? 'in-reply-to-header'
    : hasMessageIdHeader
      ? 'message-id-header'
      : 'resend_email_id';

  const replyHeadersRule: HeaderVerdict['replyHeadersRule'] = hasMessageIdHeader
    ? 'from-headers'
    : hasTopLevelMessageId
      ? 'from-message-id-field'
      : 'omit';

  return { verdict, threadingRule, canThreadInbound, replyHeadersRule, canWriteReplyHeaders, reasons };
}

/** Fail loudly if a secret appears anywhere in text we are about to print or save. */
export function findSecrets(text: string, secrets: string[]): string[] {
  return secrets.filter((secret) => secret.length >= 8 && text.includes(secret));
}
