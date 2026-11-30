import type { MailOpenLinkInput } from '../../shared/schemas/link'
import type { ExternalLinkOpener } from '../external-links'
import type { IpcHandlerMap } from './registry'

/**
 * The `mail.openLink` channel (B-10, §7.6).
 *
 * The confirmation happens in the renderer, where the user can answer it. This handler is the
 * second gate and the only route to `shell.openExternal`: the URL is screened again here
 * (`core/external-links.ts`), so a renderer that was tampered with — or a frame message that
 * forged one — cannot turn this channel into "run this for me".
 *
 * Nothing is cached and nothing is opened twice. The answer is `void`: the renderer knows which
 * URL it asked about, and echoing it back would be an invitation to trust the reply rather than
 * the click.
 */
export interface MailLinkHandlerDeps {
  opener: ExternalLinkOpener
}

export function createMailLinkHandlers(deps: MailLinkHandlerDeps): IpcHandlerMap {
  return {
    'mail.openLink': (input): Promise<void> => deps.opener.open((input as MailOpenLinkInput).url),
  }
}
