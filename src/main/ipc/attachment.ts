import type { AttachmentService } from '../core/attachments'
import type { IpcHandlerMap } from './registry'

/**
 * The two `attachment.*` channels (`docs/v1-scope.md` §5).
 *
 * The router validates the payload's shape before this runs (`attachmentDownloadInput` is
 * a strict object, so a stray field is refused), which is why there is nothing to check
 * here. What this module does own is the answer shape: `download` returns `{ localPath }`
 * and `reveal` returns `undefined`, exactly as §5 lists. Both are one call into
 * {@link AttachmentService}, so the rules (containment, re-signing, retry state) live in
 * `core` where they can be tested without Electron.
 */
export interface AttachmentHandlerDeps {
  service: AttachmentService
}

export function createAttachmentHandlers(deps: AttachmentHandlerDeps): IpcHandlerMap {
  const { service } = deps

  return {
    'attachment.download': (input): Promise<{ localPath: string }> => {
      const { attachmentId } = input as { attachmentId: string }
      return service.download({ attachmentId })
    },

    'attachment.reveal': (input): void => {
      const { attachmentId } = input as { attachmentId: string }
      service.reveal({ attachmentId })
    },
  }
}
