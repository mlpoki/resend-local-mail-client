import { z } from 'zod'
import { AppErrorException } from '../../shared/errors'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import {
  normaliseAddress,
  type IdentityRepository,
  type IdentityUpdatePatch,
} from '../db/identities.repo'
import type { DomainRepository } from '../db/domains.repo'
import { auditAction, type AuditWriter } from './audit'

/**
 * The four `identity.*` channels from `docs/v1-scope.md` §5, as one module
 * (`docs/v1-implementation-spec.md` C-01).
 *
 * The service owns the decisions that belong to neither the table nor the channel:
 *
 *  1. **An address may be saved against a domain that cannot send yet** —
 *     `技术设计案` §6.2 step 5 ("允许用户保存为本地身份"). The consequence, that the
 *     identity is then unusable as From, is not a second rule: it is
 *     `SenderIdentity.usableForFrom`, derived from the joined domain row, so the
 *     moment the domain verifies the identity becomes usable with no write.
 *  2. **A domain that is not in the local mirror is a refusal, not a save.** §6.2
 *     step 3 is "检查域名是否已配置". Without it the identity would point at no
 *     `domains` row (the foreign key would reject it anyway) and the user would get
 *     a constraint error instead of the one action that fixes it: add the domain.
 *  3. **`update` may change two fields and only two.** §6.4: "地址本身不可改，改地址
 *     等同于新建身份". The refusal names that alternative, because "invalid
 *     arguments" would leave the user looking for a field the form does not have.
 *  4. **Every write is audited** (§7.9, a security invariant). A failed attempt is
 *     recorded too: an identity that was asked for and not created is exactly what
 *     an audit trail is for.
 */
export interface IdentityServiceDeps {
  domains: Pick<DomainRepository, 'findByName'>
  repository: IdentityRepository
  /** Writes `audit_logs` rows. Optional so unit tests can omit it. */
  audit?: AuditWriter | undefined
  logger?: { warn(fields: { module?: string; operation: string; message?: string }): void } | undefined
}

/** What `identity.create` takes after validation. */
export interface CreateIdentityCommand {
  emailAddress: string
  displayName?: string | undefined
  replyTo?: string | undefined
  isDefault?: boolean | undefined
}

/** What `identity.update` takes after validation. */
export interface UpdateIdentityCommand {
  id: string
  displayName?: string | null | undefined
  replyTo?: string | null | undefined
  /** Present only so the refusal can say what to do instead. Never written. */
  emailAddress?: string | undefined
}

export interface IdentityService {
  list(): SenderIdentity[]
  create(command: CreateIdentityCommand): Promise<SenderIdentity>
  update(command: UpdateIdentityCommand): Promise<SenderIdentity>
  setDefault(id: string): Promise<SenderIdentity[]>
}

const emailFormat = z.email()

/** §8 routes address format errors to the form as INVALID_EMAIL. */
function assertEmailFormat(address: string, field: '发件地址' | '回复地址'): void {
  if (!emailFormat.safeParse(address).success) {
    throw new AppErrorException(
      'INVALID_EMAIL',
      `${field}格式不对：${address}。请输入形如 hello@example.com 的地址。`,
    )
  }
}

/**
 * Trims a display name and turns an empty one into `null`.
 *
 * A form that submits an untouched field sends `''`, which is not a name. Storing
 * it would render a blank badge and, worse, make "has a display name" true for a
 * row that shows nothing.
 */
function normaliseDisplayName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  return trimmed.length === 0 ? null : trimmed
}

/** Trims a reply-to and treats an empty string as "none". */
function normaliseReplyTo(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  assertEmailFormat(trimmed, '回复地址')
  return normaliseAddress(trimmed)
}

export function createIdentityService(deps: IdentityServiceDeps): IdentityService {
  const { domains, repository, audit, logger } = deps

  return {
    list() {
      return repository.list()
    },

    async create(command) {
      // Every refusal below is audited, including the three that happen *before* the
      // insert. The module comment promises "a failed attempt is recorded too", and an
      // earlier version only wrapped the repository call — so a malformed address, a
      // missing domain or a duplicate left no row, and the promise was false. The
      // address is used as the target even when it is unusable: it is what the user
      // tried to register, and it is not a secret.
      const address = normaliseAddress(command.emailAddress)
      const attempt = (): SenderIdentity => {
        assertEmailFormat(address, '发件地址')
        const domainName = address.slice(address.lastIndexOf('@') + 1)

        const domain = domains.findByName(domainName)
        if (domain === null) {
          // The one action that fixes this is the domain page, which is where §8
          // routes `DOMAIN_NOT_VERIFIED`.
          throw new AppErrorException(
            'DOMAIN_NOT_VERIFIED',
            `本地还没有 ${domainName} 这个域名。先到域名页添加，再回来登记地址。`,
          )
        }

        // Checked here (not only at the UNIQUE index) so the message can name the
        // address and the existing identity, which the constraint alone cannot.
        if (repository.findByAddress(address) !== null) {
          throw new AppErrorException(
            'INVALID_ARGUMENT',
            `这个地址已经有发件身份了：${address}。同一个地址只能登记一次。`,
          )
        }

        return repository.insert({
          emailAddress: address,
          domainId: domain.id,
          displayName: normaliseDisplayName(command.displayName),
          replyTo: normaliseReplyTo(command.replyTo),
          isDefault: command.isDefault === true,
        })
      }

      let created: SenderIdentity
      try {
        created = attempt()
      } catch (error) {
        // One catch for both kinds of failure — a refusal decided here and a write the
        // table rejected — because §7.9 cares that the attempt happened, not where it
        // stopped. `asWriteFailure` only rewrites errors it does not recognise.
        auditAction(audit, logger, {
          action: 'identity.create',
          actor: 'user',
          target: address,
          result: 'failed',
        })
        throw asWriteFailure(error)
      }

      auditAction(audit, logger, {
        action: 'identity.create',
        actor: 'user',
        target: address,
        result: 'ok',
      })
      return created
    },

    async update(command) {
      // §6.4. Refused before anything is read or written, so a payload that also
      // carried a display name cannot half-apply.
      //
      // Audited even though nothing was written: "someone tried to change an address"
      // is precisely the action a trail exists to keep, and the row names which
      // identity was targeted. Read before refusing so the target can be identified;
      // an unknown id has nothing to attribute to and is refused without a row.
      if (command.emailAddress !== undefined) {
        const targeted = repository.findById(command.id)
        if (targeted !== null) {
          auditAction(audit, logger, {
            action: 'identity.update',
            actor: 'user',
            target: targeted.emailAddress,
            result: 'failed',
          })
        }
        throw new AppErrorException(
          'INVALID_ARGUMENT',
          '发件地址不能改。要换地址请新建一个发件身份——已经发出去的邮件会保留原来的地址。',
        )
      }

      const hasName = command.displayName !== undefined
      const hasReplyTo = command.replyTo !== undefined
      if (!hasName && !hasReplyTo) {
        throw new AppErrorException(
          'INVALID_ARGUMENT',
          '没有要改的内容：可以改显示名或回复地址。',
        )
      }

      // `undefined` (absent) must not reach the repository: it would become a
      // `SET` clause and turn "leave alone" into "clear".
      const patch: IdentityUpdatePatch = {}
      if (hasName) patch.displayName = { value: normaliseDisplayName(command.displayName) }
      if (hasReplyTo) patch.replyTo = { value: normaliseReplyTo(command.replyTo) }

      const before = repository.findById(command.id)
      if (before === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '这个发件身份不在本地列表里，请刷新后重试')
      }

      let updated: SenderIdentity
      try {
        updated = repository.update(command.id, patch)
      } catch (error) {
        auditAction(audit, logger, {
          action: 'identity.update',
          actor: 'user',
          target: before.emailAddress,
          result: 'failed',
        })
        throw asWriteFailure(error)
      }

      auditAction(audit, logger, {
        action: 'identity.update',
        actor: 'user',
        target: updated.emailAddress,
        result: 'ok',
      })
      return updated
    },

    async setDefault(id) {
      const before = repository.findById(id)
      if (before === null) {
        throw new AppErrorException('INVALID_ARGUMENT', '这个发件身份不在本地列表里，请刷新后重试')
      }

      let listed: SenderIdentity[]
      try {
        listed = repository.setDefault(id)
      } catch (error) {
        auditAction(audit, logger, {
          action: 'identity.setDefault',
          actor: 'user',
          target: before.emailAddress,
          result: 'failed',
        })
        throw asWriteFailure(error)
      }

      auditAction(audit, logger, {
        action: 'identity.setDefault',
        actor: 'user',
        target: before.emailAddress,
        result: 'ok',
      })
      return listed
    },
  }
}

/**
 * Maps an unexpected write failure to the code §8 gives a dialog with the log path.
 *
 * A typed failure passes through: the repository already decided what a duplicate
 * address means, and re-wrapping it would turn a useful message into
 * "写入本地数据失败了".
 */
function asWriteFailure(error: unknown): unknown {
  if (error instanceof AppErrorException) return error
  return new AppErrorException('DATABASE_ERROR', 'Could not write the sender identity')
}
