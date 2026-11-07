import { describe, expect, it } from 'vitest';
import {
  analyzeHeaders,
  decideHeaderAvailability,
  parseEnvFile,
  shapeOf,
  renderShape,
  type HeaderAnalysis,
} from '../../spikes/lib';

describe('parseEnvFile', () => {
  it('ignores comments, blank lines and CRLF line endings', () => {
    const parsed = parseEnvFile(
      ['# comment', '', 'A=1', 'B = "two"', "C='three'", 'D='].join('\r\n'),
    );
    expect(parsed).toEqual({ A: '1', B: 'two', C: 'three', D: '' });
  });

  it('keeps the first occurrence and drops malformed lines', () => {
    const parsed = parseEnvFile(['K=first', 'K=second', 'not an assignment', '=nokey'].join('\n'));
    expect(parsed).toEqual({ K: 'first' });
  });
});

describe('shapeOf', () => {
  it('never exposes an email address, URL or data URI verbatim', () => {
    const shape = shapeOf({
      to: ['someone@example.com'],
      download_url: 'https://example.test/file?token=abc123',
      html: 'data:image/png;base64,AAAA',
    });
    expect(JSON.stringify(renderShape(shape))).not.toContain('someone@example.com');
    expect(JSON.stringify(renderShape(shape))).not.toContain('token=abc123');
    expect(JSON.stringify(renderShape(shape))).not.toContain('base64,AAAA');
  });

  it('marks header-bearing shapes by redaction kind and length', () => {
    const shape = shapeOf('a@b.test');
    expect(shape).toEqual({ kind: 'string', redaction: 'email', length: 8 });
  });

  it('classifies a display-name address and a bare address as email', () => {
    expect(shapeOf('Ada <ada@example.com>')).toMatchObject({ redaction: 'email' });
    expect(shapeOf('a@b.test')).toMatchObject({ redaction: 'email' });
  });

  it('classifies signed URLs before generic blobs', () => {
    expect(shapeOf('https://x.test/y?z=1')).toMatchObject({ redaction: 'url' });
    expect(shapeOf('data:text/plain,abc')).toMatchObject({ redaction: 'data-uri' });
  });

  it('classifies message ids as their own kind so they are never printed raw', () => {
    expect(shapeOf('<abc@mail.example.com>')).toMatchObject({ redaction: 'message-id' });
  });

  it('describes arrays by length with the first item shape', () => {
    expect(shapeOf(['x'])).toEqual({
      kind: 'array',
      length: 1,
      item: { kind: 'string', redaction: 'text', length: 1 },
    });
    expect(shapeOf([])).toEqual({ kind: 'array', length: 0, item: null });
  });

  it('describes objects by key without values', () => {
    expect(shapeOf({ a: 1, b: null })).toEqual({
      kind: 'object',
      keys: {
        a: { kind: 'number' },
        b: { kind: 'null' },
      },
    });
  });

  it('stops recursing at the depth limit', () => {
    expect(shapeOf({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }, 0, 3)).toMatchObject({
      kind: 'object',
      keys: {
        a: { kind: 'object', keys: { b: { kind: 'object', keys: { c: { kind: 'truncated' } } } } },
      },
    });
  });
});

describe('analyzeHeaders', () => {
  it('reports lowercase key form and detects the threading trio case-insensitively', () => {
    const analysis = analyzeHeaders({
      'message-id': '<a@b.test>',
      'in-reply-to': '<c@d.test>',
      references: '<c@d.test> <e@f.test>',
      subject: 'hi',
    });
    expect(analysis.entryCount).toBe(4);
    expect(analysis.keyForm).toBe('lowercase');
    expect(analysis.present).toEqual({
      'message-id': true,
      'in-reply-to': true,
      references: true,
    });
    expect(analysis.keyNames).not.toContain('hi');
  });

  it('detects mixed key form', () => {
    expect(analyzeHeaders({ 'Message-Id': 'x' }).keyForm).toBe('mixed');
    expect(analyzeHeaders({ 'Subject': 'x' }).keyForm).toBe('mixed');
  });

  it('treats null and undefined headers as an empty analysis', () => {
    const analysis = analyzeHeaders(null);
    expect(analysis.entryCount).toBe(0);
    expect(analysis.present).toEqual({
      'message-id': false,
      'in-reply-to': false,
      references: false,
    });
  });

  it('does not treat a blank string value as present', () => {
    expect(analyzeHeaders({ 'message-id': '   ' }).present['message-id']).toBe(false);
  });
});

describe('decideHeaderAvailability', () => {
  const none = analyzeHeaders(null);
  const full: HeaderAnalysis = analyzeHeaders({
    'message-id': '<a@b>',
    'in-reply-to': '<c@d>',
    references: '<c@d>',
  });
  const messageIdOnly: HeaderAnalysis = analyzeHeaders({ 'message-id': '<a@b>' });

  it('returns available and can thread inbound when the trio is in headers', () => {
    const verdict = decideHeaderAvailability(full, false);
    expect(verdict.verdict).toBe('available');
    expect(verdict.threadingRule).toBe('in-reply-to-header');
    expect(verdict.replyHeadersRule).toBe('from-headers');
    expect(verdict.canThreadInbound).toBe(true);
  });

  it('returns partial when only message_id survives as a top-level field', () => {
    const verdict = decideHeaderAvailability(none, true);
    expect(verdict.verdict).toBe('partial');
    expect(verdict.threadingRule).toBe('resend_email_id');
    expect(verdict.replyHeadersRule).toBe('from-message-id-field');
    expect(verdict.canThreadInbound).toBe(false);
    expect(verdict.canWriteReplyHeaders).toBe(true);
  });

  it('returns partial when Message-ID is readable but no reply headers are', () => {
    const verdict = decideHeaderAvailability(messageIdOnly, false);
    expect(verdict.verdict).toBe('partial');
    expect(verdict.replyHeadersRule).toBe('from-headers');
    expect(verdict.canThreadInbound).toBe(false);
  });

  it('returns unavailable when neither source carries Message-ID', () => {
    const verdict = decideHeaderAvailability(none, false);
    expect(verdict.verdict).toBe('unavailable');
    expect(verdict.threadingRule).toBe('resend_email_id');
    expect(verdict.replyHeadersRule).toBe('omit');
    expect(verdict.canWriteReplyHeaders).toBe(false);
  });
});
