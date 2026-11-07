import type { DomainService } from '../core/domains'
import type { Domain } from '../../shared/schemas/domain-types'
import type { IpcHandlerMap } from './registry'

/**
 * The three `domain.*` channels from `docs/v1-scope.md` §5.
 *
 * Thin on purpose: input validation is the router's job (Zod, before the handler
 * runs) and every rule lives in {@link DomainService}, which is unit-tested
 * without Electron. This module only adapts a validated payload to a service
 * call and names the field each channel takes.
 */
export interface DomainHandlerDeps {
  service: DomainService
}

export function createDomainHandlers(deps: DomainHandlerDeps): IpcHandlerMap {
  const { service } = deps

  return {
    'domain.list': (): Promise<Domain[]> => service.list(),

    'domain.create': (input): Promise<Domain> => {
      // The router already validated the shape; this narrows without a cast.
      const { domainName } = input as { domainName: string }
      return service.create({ name: domainName })
    },

    'domain.verify': (input): Promise<Domain> => {
      const { id } = input as { id: string }
      return service.verify(id)
    },
  }
}
