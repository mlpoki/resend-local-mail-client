import { afterEach, describe, expect, it } from 'vitest'
import { createReplyService } from '../../src/main/core/reply'
import { createDomainRepository } from '../../src/main/db/domains.repo'
import { createIdentityRepository } from '../../src/main/db/identities.repo'
import { getReplySourceEmail } from '../../src/main/db/mail-detail.query'
import { createIpcRouter } from '../../src/main/ipc/registry'
import { createReplyHandlers } from '../../src/main/ipc/reply'
import { cleanupDatabases, freshDatabase } from '../db/temporary-database'

afterEach(cleanupDatabases)

describe('reply IPC handlers', () => {
  it('routes reply.prepare and rejects invalid payloads', async () => {
    const now = () => new Date('2026-12-01T08:00:00.000Z')
    const database = freshDatabase('ipc-reply-')
    const domains = createDomainRepository({ database, now })
    const identities = createIdentityRepository({ database, now })
    const domain = domains.upsert({
      resendDomainId: 'rd-ipc',
      name: 'example.com',
      status: 'verified',
      region: 'us-east-1',
      createdAt: now().toISOString(),
      canSend: true,
      canReceive: true,
      records: null,
    })
    identities.insert({
      emailAddress: 'alice@example.com',
      domainId: domain.id,
      displayName: 'Alice',
      replyTo: null,
      isDefault: true,
    })
    database
      .prepare(
        `INSERT INTO received_emails
          (id, resend_email_id, thread_id, from_address, subject, text_body, html_body, search_text,
           headers_json, message_id, in_reply_to, received_at, sync_status, created_at)
         VALUES ('mail-1', 're-1', 't-1', 'Bob <bob@remote.test>', 'Hi', '', NULL, '', ?, 'm1@remote.test', NULL, ?, 'complete', ?)`,
      )
      .run(JSON.stringify({ 'message-id': '<m1@remote.test>' }), now().toISOString(), now().toISOString())
    database
      .prepare('INSERT INTO email_recipients (email_id, address, kind) VALUES (?, ?, ?)')
      .run('mail-1', 'alice@example.com', 'to')

    const service = createReplyService({
      readEmail: (emailId) => getReplySourceEmail(database, emailId),
      domains,
      identities,
    })
    const router = createIpcRouter(createReplyHandlers({ service }))

    const invalid = await router('reply.prepare', { emailId: '' })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })

    const okResult = await router('reply.prepare', { emailId: 'mail-1' })
    expect(okResult).toEqual({
      ok: true,
      data: {
        from: 'alice@example.com',
        fromSendable: true,
        fallbackTier: 'exact',
        fallbackReason: null,
        matchedRecipient: 'alice@example.com',
        to: ['bob@remote.test'],
        subject: 'Re: Hi',
        inReplyTo: '<m1@remote.test>',
        references: ['<m1@remote.test>'],
        threadUncertain: false,
        threadUncertainReason: null,
      },
    })
  })
})
