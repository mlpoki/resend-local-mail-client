/**
 * Real-Electron acceptance driver for ticket 13 (reply fallback & Tiptap compose UI).
 *
 * Uses a real Electron window over CDP (`scripts/lib/electron-harness.mjs`) on a
 * throwaway profile and seeds local domains/identities/inbound mails directly in
 * SQLite to verify every C-05 and C-06 acceptance criterion end-to-end.
 *
 * Usage: node scripts/e2e-compose.mjs [--keep]
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createResults,
  launch,
  stopGracefully,
  waitFor,
} from './lib/electron-harness.mjs'

const keep = process.argv.includes('--keep')
const { record, finish } = createResults()
const Database = createRequire(import.meta.url)('better-sqlite3')

const profileDir = mkdtempSync(join(tmpdir(), 'resend-compose-'))
const dbPath = join(profileDir, 'database', 'mail.db')
let handle = null

function withDb(fn) {
  const db = new Database(dbPath)
  try {
    db.pragma('foreign_keys = ON')
    return fn(db)
  } finally {
    db.close()
  }
}

async function skipOnboardingIfShown(cdp) {
  const state = await waitFor(
    async () => {
      const s = await cdp.evaluate(`({
        inbox: document.querySelector('#inbox-title') !== null,
        onboarding: document.querySelector('#onboarding-title') !== null,
      })`)
      return s.inbox || s.onboarding ? s : null
    },
    { what: 'the app shell' },
  )
  if (!state.onboarding) return
  await cdp.evaluate(`document.querySelector('.onboarding .secondary').click(); true`)
  await waitFor(() => cdp.evaluate(`document.querySelector('#inbox-title') !== null`), {
    what: 'inbox after skipping onboarding',
  })
}

function seedFixture() {
  const now = '2026-12-01T10:00:00.000Z'
  withDb((db) => {
    const insertDomain = db.prepare(
      `INSERT INTO domains
        (id, resend_domain_id, domain_name, purpose, can_send, can_receive, status, dns_snapshot, last_checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    insertDomain.run('d-send', 'rd-send', 'send.example.com', 'both', 1, 1, 'verified', now, now, now)
    insertDomain.run('d-sub-recv', 'rd-sub-recv', 'ml.example.com', 'receiving', 0, 1, 'verified', now, now, now)
    insertDomain.run('d-root', 'rd-root', 'example.com', 'sending', 1, 0, 'verified', now, now, now)
    insertDomain.run('d-default', 'rd-default', 'otherbrand.com', 'sending', 1, 0, 'verified', now, now, now)
    insertDomain.run('d-recv-only', 'rd-recv-only', 'recv-only.net', 'receiving', 0, 1, 'verified', now, now, now)
    insertDomain.run('d-unverified', 'rd-unverified', 'unverified.org', 'both', 0, 1, 'pending_dns', now, now, now)

    const insertIdentity = db.prepare(
      `INSERT INTO sender_identities
        (id, domain_id, email_address, display_name, reply_to, is_default, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    insertIdentity.run('id-support', 'd-send', 'support@send.example.com', 'Support', 0, now)
    insertIdentity.run('id-root', 'd-root', 'hi@example.com', 'Root', 0, now)
    insertIdentity.run('id-default', 'd-default', 'me@otherbrand.com', 'Default Me', 1, now)
    insertIdentity.run('id-blocked', 'd-unverified', 'blocked@unverified.org', 'Blocked', 0, now)

    const insertMail = db.prepare(
      `INSERT INTO received_emails
        (id, resend_email_id, thread_id, from_address, subject, text_body, html_body, search_text,
         headers_json, message_id, in_reply_to, received_at, sync_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, 'complete', ?)`,
    )
    const insertRecipient = db.prepare(
      'INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)',
    )

    insertMail.run(
      'm-tier1',
      're-tier1',
      'th-tier1',
      'Alice <alice@client.test>',
      'Tier 1 Question',
      'Need help',
      'Need help',
      JSON.stringify({
        'message-id': '<m1@client.test>',
        references: '<root@client.test>',
      }),
      'm1@client.test',
      '2026-12-01T10:04:00.000Z',
      now,
    )
    insertRecipient.run('m-tier1', 'support@send.example.com', 'to')

    insertMail.run(
      'm-tier2',
      're-tier2',
      'th-tier2',
      'bob@client.test',
      'Tier 2 Question',
      'Root domain fallback',
      'Root domain fallback',
      JSON.stringify({ 'message-id': '<m2@client.test>' }),
      'm2@client.test',
      '2026-12-01T10:03:00.000Z',
      now,
    )
    insertRecipient.run('m-tier2', 'box@ml.example.com', 'to')

    insertMail.run(
      'm-tier3',
      're-tier3',
      'th-tier3',
      'carol@client.test',
      'Tier 3 Question',
      'Default fallback',
      'Default fallback',
      JSON.stringify({ 'message-id': '<m3@client.test>' }),
      'm3@client.test',
      '2026-12-01T10:02:00.000Z',
      now,
    )
    insertRecipient.run('m-tier3', 'news@recv-only.net', 'to')

    insertMail.run(
      'm-noid',
      're-noid',
      'th-noid',
      'dave@client.test',
      'No Message-ID Mail',
      'Orphan thread',
      'Orphan thread',
      null,
      null,
      '2026-12-01T10:01:00.000Z',
      now,
    )
    insertRecipient.run('m-noid', 'support@send.example.com', 'to')
  })
}

async function openMailAndReply(cdp, subjectText) {
  await cdp.evaluate(`document.querySelector('[data-testid="tab-inbox"]').click(); true`)
  await waitFor(
    () =>
      cdp.evaluate(`Array.from(document.querySelectorAll('[data-testid="mail-row"]')).some(el => el.textContent.includes(${JSON.stringify(subjectText)}))`),
    { what: `mail row ${subjectText}` },
  )
  await cdp.evaluate(`
    (() => {
      const row = Array.from(document.querySelectorAll('[data-testid="mail-row"]'))
        .find(el => el.textContent.includes(${JSON.stringify(subjectText)}));
      row.querySelector('.row-main').click();
      return true;
    })()
  `)
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-testid="detail-reply"]') !== null`), {
    what: `detail-reply for ${subjectText}`,
  })
  await cdp.evaluate(`document.querySelector('[data-testid="detail-reply"]').click(); true`)
  await waitFor(
    () =>
      cdp.evaluate(
        `document.querySelector('[data-testid="compose-page"]') !== null && document.querySelector('[data-testid="compose-loading"]') === null`,
      ),
    { what: `compose page for ${subjectText}` },
  )
}

try {
  handle = await launch(profileDir)
  await skipOnboardingIfShown(handle.cdp)

  seedFixture()

  // Trigger inbox reload by switching tab to domains and back to inbox
  await handle.cdp.evaluate(`document.querySelector('[data-testid="tab-domains"]').click(); true`)
  await waitFor(() => handle.cdp.evaluate(`document.querySelector('[data-testid="tab-inbox"]') !== null`), {
    what: 'domains tab',
  })

  // 1. Tier 1 reply + Tiptap body + preview parity + draft persistence with In-Reply-To & References
  await openMailAndReply(handle.cdp, 'Tier 1 Question')
  const tier1Info = await handle.cdp.evaluate(`({
    tier: document.querySelector('[data-testid="from-fallback-notice"]')?.getAttribute('data-fallback-tier'),
    notice: document.querySelector('[data-testid="from-fallback-notice"]')?.textContent ?? '',
    from: document.querySelector('[data-testid="compose-from"]')?.value ?? '',
    subject: document.querySelector('[data-testid="compose-subject"]')?.value ?? '',
  })`)
  record(
    '一级回退命中原收件地址且提示含实际地址',
    tier1Info.tier === 'exact' &&
      tier1Info.from === 'support@send.example.com' &&
      tier1Info.notice.includes('support@send.example.com') &&
      tier1Info.subject === 'Re: Tier 1 Question',
    JSON.stringify(tier1Info),
  )

  // Type into Tiptap editor and toggle preview
  await handle.cdp.evaluate(`
    (() => {
      const editor = document.querySelector('[data-testid="compose-editor-content"]');
      editor.focus();
      editor.innerHTML = '<h2>Reply Heading</h2><p>Hello <strong>Resend</strong> <a href="https://example.com">docs</a></p>';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
  `)
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="compose-toggle-preview"]') !== null`,
      ),
    { what: 'preview button' },
  )
  await handle.cdp.evaluate(`document.querySelector('[data-testid="compose-toggle-preview"]').click(); true`)
  await waitFor(
    () => handle.cdp.evaluate(`document.querySelector('[data-testid="compose-preview"]') !== null`),
    { what: 'compose preview panel' },
  )

  const previewData = await handle.cdp.evaluate(`({
    html: document.querySelector('[data-testid="compose-preview"]')?.getAttribute('data-serialized-html') ?? '',
    text: document.querySelector('[data-testid="compose-preview-text"]')?.textContent ?? '',
  })`)

  await handle.cdp.evaluate(`document.querySelector('[data-testid="compose-save-draft"]').click(); true`)
  const saveOutcome = await waitFor(
    () =>
      handle.cdp.evaluate(`(() => {
        const st = document.querySelector('[data-testid="compose-status"]')?.textContent ?? null;
        const err = document.querySelector('[data-testid="compose-error"]')?.textContent ?? null;
        const toErr = document.querySelector('[data-testid="compose-to-error"]')?.textContent ?? null;
        if (st || err || toErr) return { st, err, toErr };
        return null;
      })()`),
    { what: 'draft saved status or error' },
  )
  if (saveOutcome.err || saveOutcome.toErr) {
    throw new Error(`saveDraft failed: ${JSON.stringify(saveOutcome)}`)
  }

  const tier1DraftRow = withDb((db) =>
    db
      .prepare(
        'SELECT from_address, subject, html_body, text_body, in_reply_to, references_json FROM outbound_emails ORDER BY created_at DESC LIMIT 1',
      )
      .get(),
  )
  record(
    '预览与提交共用同一序列化结果，且正确写入 In-Reply-To 与追加 References',
    tier1DraftRow !== undefined &&
      tier1DraftRow.html_body === previewData.html &&
      tier1DraftRow.text_body === previewData.text &&
      tier1DraftRow.in_reply_to === '<m1@client.test>' &&
      tier1DraftRow.references_json === JSON.stringify(['<root@client.test>', '<m1@client.test>']),
    JSON.stringify({ previewData, tier1DraftRow }),
  )

  // 2. Tier 2 same-root-domain fallback
  await openMailAndReply(handle.cdp, 'Tier 2 Question')
  const tier2Info = await handle.cdp.evaluate(`({
    tier: document.querySelector('[data-testid="from-fallback-notice"]')?.getAttribute('data-fallback-tier'),
    notice: document.querySelector('[data-testid="from-fallback-notice"]')?.textContent ?? '',
    from: document.querySelector('[data-testid="compose-from"]')?.value ?? '',
  })`)
  record(
    '二级回退落到同根域身份且提示含实际地址',
    tier2Info.tier === 'same_root_domain' &&
      tier2Info.from === 'hi@example.com' &&
      tier2Info.notice.includes('box@ml.example.com') &&
      tier2Info.notice.includes('hi@example.com'),
    JSON.stringify(tier2Info),
  )

  // 3. Tier 3 default fallback
  await openMailAndReply(handle.cdp, 'Tier 3 Question')
  const tier3Info = await handle.cdp.evaluate(`({
    tier: document.querySelector('[data-testid="from-fallback-notice"]')?.getAttribute('data-fallback-tier'),
    notice: document.querySelector('[data-testid="from-fallback-notice"]')?.textContent ?? '',
    from: document.querySelector('[data-testid="compose-from"]')?.value ?? '',
  })`)
  record(
    '三级回退落到默认身份且提示含实际地址',
    tier3Info.tier === 'default' &&
      tier3Info.from === 'me@otherbrand.com' &&
      tier3Info.notice.includes('news@recv-only.net') &&
      tier3Info.notice.includes('me@otherbrand.com'),
    JSON.stringify(tier3Info),
  )

  // 4. Missing message_id -> independent mail + uncertain thread notice
  await openMailAndReply(handle.cdp, 'No Message-ID Mail')
  const noIdInfo = await handle.cdp.evaluate(`({
    uncertain: document.querySelector('[data-testid="thread-uncertain-notice"]')?.textContent ?? '',
  })`)
  await handle.cdp.evaluate(`document.querySelector('[data-testid="compose-save-draft"]').click(); true`)
  await waitFor(
    () =>
      handle.cdp.evaluate(`document.querySelector('[data-testid="compose-status"]') !== null`),
    { what: 'no-id draft saved status' },
  )
  const noIdDraftRow = withDb((db) =>
    db
      .prepare(
        'SELECT subject, in_reply_to, references_json FROM outbound_emails ORDER BY created_at DESC LIMIT 1',
      )
      .get(),
  )
  record(
    '原信无 Message-ID 时显示线程关系不确定且不写回复头',
    noIdInfo.uncertain.includes('线程关系不确定') &&
      noIdDraftRow?.in_reply_to === null &&
      (noIdDraftRow?.references_json === null || noIdDraftRow?.references_json === '[]'),
    JSON.stringify({ noIdInfo, noIdDraftRow }),
  )

  // 5. Top-bar compose button + blocked domain disables send + invalid email inline error
  await handle.cdp.evaluate(`document.querySelector('[data-testid="btn-compose"]').click(); true`)
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="compose-page"]') !== null && document.querySelector('[data-testid="compose-loading"]') === null`,
      ),
    { what: 'new compose page' },
  )

  await handle.cdp.evaluate(`
    (() => {
      const sel = document.querySelector('[data-testid="compose-from"]');
      sel.value = 'blocked@unverified.org';
      sel.dispatchEvent(new Event('change'));
      const to = document.querySelector('[data-testid="compose-to"]');
      to.value = 'bad-email';
      to.dispatchEvent(new Event('input'));
      to.dispatchEvent(new Event('blur'));
      return true;
    })()
  `)
  await waitFor(
    () =>
      handle.cdp.evaluate(
        `document.querySelector('[data-testid="compose-domain-blocked"]') !== null && document.querySelector('[data-testid="compose-to-error"]') !== null`,
      ),
    { what: 'domain blocked and invalid email inline notices' },
  )

  const formCheck = await handle.cdp.evaluate(`({
    domainBlocked: document.querySelector('[data-testid="compose-domain-blocked"]')?.textContent ?? '',
    toError: document.querySelector('[data-testid="compose-to-error"]')?.textContent ?? '',
    sendDisabled: document.querySelector('[data-testid="compose-send"]')?.disabled ?? false,
  })`)
  record(
    '域名不可发时发送按钮禁用并说明原因，非法地址内联报错',
    formCheck.domainBlocked.includes('unverified.org') &&
      formCheck.toError.includes('bad-email') &&
      formCheck.sendDisabled === true,
    JSON.stringify(formCheck),
  )
} finally {
  if (handle !== null) await stopGracefully(handle)
  if (!keep) rmSync(profileDir, { recursive: true, force: true })
  else console.log(`Kept profile at ${profileDir}`)
}

finish()
