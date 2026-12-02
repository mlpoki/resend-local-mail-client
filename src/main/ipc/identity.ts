import type { IdentityService } from '../core/identities'
import type { SenderIdentity } from '../../shared/schemas/identity-types'
import type { IpcHandlerMap } from './registry'

/**
 * The four `identity.*` channels from `docs/v1-scope.md` §5.
 *
 * Thin on purpose, exactly like `domain.ts`: Zod validates the shape (the router
 * runs it before any handler), every rule lives in {@link IdentityService}, and
 * this module only names the fields each channel takes.
 *
 * One thing is *not* thin: `identity.update` forwards `emailAddress` when it is
 * present, even though the service refuses it. Dropping the field here would turn
 * the refusal into a silent success — the user would be told the update worked
 * while the address was quietly ignored. The schema declares the field for this
 * reason (`shared/schemas/identity.ts`) and the service turns it into a message;
 * this layer must not undo that by omission.
 */
export interface IdentityHandlerDeps {
  service: IdentityService
}

export function createIdentityHandlers(deps: IdentityHandlerDeps): IpcHandlerMap {
  const { service } = deps

  return {
    'identity.list': (): SenderIdentity[] => service.list(),

    'identity.create': (input): Promise<SenderIdentity> => {
      const { emailAddress, displayName, replyTo, isDefault } = input as {
        emailAddress: string
        displayName?: string | undefined
        replyTo?: string | undefined
        isDefault?: boolean | undefined
      }
      return service.create({ emailAddress, displayName, replyTo, isDefault })
    },

    'identity.setDefault': (input): Promise<SenderIdentity[]> => {
      const { id } = input as { id: string }
      return service.setDefault(id)
    },

    'identity.update': (input): Promise<SenderIdentity> => {
      const { id, displayName, replyTo, emailAddress } = input as {
        id: string
        displayName?: string | null | undefined
        replyTo?: string | null | undefined
        emailAddress?: string | undefined
      }
      return service.update({ id, displayName, replyTo, emailAddress })
    },

    'identity.delete': (input): Promise<SenderIdentity[]> => {
      const { id } = input as { id: string }
      return service.deleteIdentity(id)
    },
  }
}
