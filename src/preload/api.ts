import type { AddressSetPreferenceInput } from '../shared/schemas/address'
import type { InvokeIpc } from '../shared/ipc'
import type { CredentialSetInput } from '../shared/schemas/credential'
import type { DomainCreateInput, DomainVerifyInput } from '../shared/schemas/domain'
import type { SyncRunInput } from '../shared/schemas/sync'
import type { MailListInput, MailSetFlagsInput, MailGetInput, MailPermanentDeleteInput } from '../shared/schemas/mail'
import type { MailOpenLinkInput } from '../shared/schemas/link'
import type {
  AttachmentDownloadInput,
  AttachmentRevealInput,
} from '../shared/schemas/attachment'
import type {
  OutboundDraftInput,
  OutboundListInput,
  OutboundResolveUnknownInput,
  OutboundSendInput,
} from '../shared/schemas/outbound'
import type { ReplyPrepareInput } from '../shared/schemas/reply'
import type { BackupExportInput, BackupRestoreInput } from '../shared/schemas/backup'
import type {
  IdentityCreateInput,
  IdentityDeleteInput,
  IdentitySetDefaultInput,
  IdentityUpdateInput,
} from '../shared/schemas/identity'
import type { SettingsSetInput } from '../shared/schemas/settings'

/**
 * The renderer-facing API. Its flattened method names must equal
 * `IPC_CHANNELS` exactly; the contract test compares the two sets.
 */
export function createApi(invoke: InvokeIpc) {
  return {
    credential: {
      status: () => invoke('credential.status'),
      set: (input: CredentialSetInput) => invoke('credential.set', input),
      clear: () => invoke('credential.clear'),
    },
    domain: {
      list: () => invoke('domain.list'),
      create: (input: DomainCreateInput) => invoke('domain.create', input),
      verify: (input: DomainVerifyInput) => invoke('domain.verify', input),
    },
    sync: {
      run: (input: SyncRunInput) => invoke('sync.run', input),
      status: () => invoke('sync.status'),
    },
    mail: {
      list: (input: MailListInput) => invoke('mail.list', input),
      get: (input: MailGetInput) => invoke('mail.get', input),
      openLink: (input: MailOpenLinkInput) => invoke('mail.openLink', input),
      setFlags: (input: MailSetFlagsInput) => invoke('mail.setFlags', input),
      softDelete: (input: MailGetInput) => invoke('mail.softDelete', input),
      restore: (input: MailGetInput) => invoke('mail.restore', input),
      permanentDelete: (input: MailPermanentDeleteInput) => invoke('mail.permanentDelete', input),
      emptyTrash: () => invoke('mail.emptyTrash'),
    },
    address: {
      list: () => invoke('address.list'),
      setPreference: (input: AddressSetPreferenceInput) => invoke('address.setPreference', input),
    },
    attachment: {
      download: (input: AttachmentDownloadInput) => invoke('attachment.download', input),
      reveal: (input: AttachmentRevealInput) => invoke('attachment.reveal', input),
    },
    outbound: {
      draft: (input: OutboundDraftInput) => invoke('outbound.draft', input),
      send: (input: OutboundSendInput) => invoke('outbound.send', input),
      list: (input: OutboundListInput) => invoke('outbound.list', input),
      resolveUnknown: (input: OutboundResolveUnknownInput) =>
        invoke('outbound.resolveUnknown', input),
    },
    reply: {
      prepare: (input: ReplyPrepareInput) => invoke('reply.prepare', input),
    },
    backup: {
      export: (input: BackupExportInput) => invoke('backup.export', input),
      restore: (input: BackupRestoreInput) => invoke('backup.restore', input),
    },
    identity: {
      list: () => invoke('identity.list'),
      create: (input: IdentityCreateInput) => invoke('identity.create', input),
      setDefault: (input: IdentitySetDefaultInput) => invoke('identity.setDefault', input),
      update: (input: IdentityUpdateInput) => invoke('identity.update', input),
      delete: (input: IdentityDeleteInput) => invoke('identity.delete', input),
    },
    settings: {
      get: () => invoke('settings.get'),
      set: (input: SettingsSetInput) => invoke('settings.set', input),
      pickSound: () => invoke('settings.pickSound'),
      soundData: () => invoke('settings.soundData'),
    },
  }
}

export type MailApi = ReturnType<typeof createApi>
