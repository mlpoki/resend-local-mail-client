import type { ZodType } from 'zod'
import type { IpcChannel } from '../ipc'

import { credentialSetInput, noInput } from './credential'
import { domainCreateInput, domainVerifyInput } from './domain'
import { syncRunInput } from './sync'
import {
  mailGetInput,
  mailListInput,
  mailPermanentDeleteInput,
  mailSetFlagsInput,
} from './mail'
import { addressListInput, addressSetPreferenceInput } from './address'
import { attachmentDownloadInput, attachmentRevealInput } from './attachment'
import { mailOpenLinkInput } from './link'
import {
  outboundDraftInput,
  outboundListInput,
  outboundResolveUnknownInput,
  outboundSendInput,
} from './outbound'
import { replyPrepareInput } from './reply'
import { backupExportInput, backupRestoreInput } from './backup'
import {
  identityCreateInput,
  identityDeleteInput,
  identitySetDefaultInput,
  identityUpdateInput,
} from './identity'
import { settingsSetInput } from './settings'

/**
 * Every whitelisted channel must have an input schema. `Record<IpcChannel, …>`
 * makes a missing channel a type error, and the contract test also compares the
 * runtime key set against `IPC_CHANNELS`.
 */
export const CHANNEL_INPUT_SCHEMAS: Record<IpcChannel, ZodType> = {
  'credential.status': noInput,
  'credential.set': credentialSetInput,
  'credential.clear': noInput,
  'domain.list': noInput,
  'domain.create': domainCreateInput,
  'domain.verify': domainVerifyInput,
  'sync.run': syncRunInput,
  'sync.status': noInput,
  'mail.list': mailListInput,
  'mail.get': mailGetInput,
  'mail.openLink': mailOpenLinkInput,
  'mail.setFlags': mailSetFlagsInput,
  'mail.softDelete': mailGetInput,
  'mail.restore': mailGetInput,
  'mail.permanentDelete': mailPermanentDeleteInput,
  'mail.emptyTrash': noInput,
  'address.list': addressListInput,
  'address.setPreference': addressSetPreferenceInput,
  'attachment.download': attachmentDownloadInput,
  'attachment.reveal': attachmentRevealInput,
  'outbound.draft': outboundDraftInput,
  'outbound.send': outboundSendInput,
  'outbound.list': outboundListInput,
  'outbound.resolveUnknown': outboundResolveUnknownInput,
  'reply.prepare': replyPrepareInput,
  'backup.export': backupExportInput,
  'backup.restore': backupRestoreInput,
  'identity.list': noInput,
  'identity.create': identityCreateInput,
  'identity.setDefault': identitySetDefaultInput,
  'identity.update': identityUpdateInput,
  'identity.delete': identityDeleteInput,
  'settings.get': noInput,
  'settings.set': settingsSetInput,
  'settings.pickSound': noInput,
  'settings.soundData': noInput,
}
