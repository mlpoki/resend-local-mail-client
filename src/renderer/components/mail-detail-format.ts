import type { MailAttachment } from '../../shared/schemas/mail-detail'

/**
 * What the detail page says, separated from how it draws it (B-11).
 *
 * Same split as `mail-list-format.ts`: every decision that could be wrong — a size, an extension,
 * a status — is a pure function here, and the `.vue` file is left with layout. The repository has
 * no DOM test environment for `tests/`, so keeping the logic out of the component is also what
 * makes it testable at all.
 */

/**
 * A byte count as a person reads it.
 *
 * Binary units (1024) because that is what a Windows user's file properties shows, and mixing
 * decimal into a UI that sits next to Explorer's numbers produces a size that does not match the
 * file on disk. `null` — a sender that declared no size — is answered as an empty string rather
 * than `0 B`, which would be a claim.
 */
export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${String(Math.round(bytes))} B`

  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }

  /**
   * One decimal while the value is under 100, none above.
   *
   * The first version used "under 10", which turned 98.67 KB into `99 KB` — the same number the
   * test had already been written against as `98.7 KB`, and more importantly a rounding that
   * makes two genuinely different sizes (98.3 and 99.4) read identically. Under 100 keeps a
   * fractional digit where it still distinguishes values, and drops it where it does not.
   */
  const rounded = value < 100 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${String(rounded)} ${units[unit] ?? 'TB'}`
}

/**
 * The extension the sender's filename actually ends in, upper-cased, or `''`.
 *
 * This is the *real* extension — the point of the ticket's "显示真实扩展名". Two rules that are
 * easy to get wrong:
 *
 *  - **A dotfile has no extension.** `.gitignore` is a name, not a `.gitignore` file of type
 *    "gitignore"; answering `GITIGNORE` would be inventing one.
 *  - **A trailing dot and a very long "extension" are not extensions.** `report.` and
 *    `archive.tar.gz` are the cases; the second is answered `GZ` (its real final extension), and
 *    the first is answered `''`.
 */
export function fileExtension(filename: string): string {
  const name = filename.trim()
  if (name.length === 0) return ''

  const lastDot = name.lastIndexOf('.')
  // No dot, or a leading dot (a dotfile), or a dot as the final character.
  if (lastDot <= 0 || lastDot === name.length - 1) return ''

  const extension = name.slice(lastDot + 1)
  // A "extension" longer than this is almost certainly a name that contains a dot, not a type.
  if (extension.length > 12) return ''
  // An extension is alphanumeric (plus a few real-world forms); anything else is a filename.
  if (!/^[A-Za-z0-9]+$/u.test(extension)) return ''
  return extension.toUpperCase()
}

/** What to show as an attachment's name when the sender gave none. */
export function attachmentLabel(attachment: MailAttachment): string {
  const name = attachment.filename.trim()
  return name.length > 0 ? name : '（未命名附件）'
}

/**
 * The second line under an attachment's name: type, size, and what the app has done with it.
 *
 * Deliberately *not* a single "downloaded / not downloaded" boolean. Four states exist and three
 * of them need different copy:
 *
 *  - `pending` — nothing has been fetched. Saying "not downloaded" is fine.
 *  - `done` — the bytes are on disk; offer reveal.
 *  - `failed` — a download was attempted and stopped. This is retryable and must say so, or the
 *    user is left with a dead control.
 *  - `skipped` — B-05 declined to inline an *image*. It is not a user-facing file operation, so
 *    it reads as "内嵌图片未内联" plus the reason, which is the only thing that explains the gap in
 *    the body.
 */
export function attachmentMeta(attachment: MailAttachment): string {
  const parts: string[] = []

  const extension = fileExtension(attachment.filename)
  if (extension.length > 0) parts.push(extension)
  else if (attachment.contentType !== null && attachment.contentType.trim().length > 0) {
    parts.push(attachment.contentType.trim())
  }

  const size = formatBytes(attachment.size)
  if (size.length > 0) parts.push(size)

  parts.push(attachmentStatusLabel(attachment))

  return parts.join(' · ')
}

/** The status half of {@link attachmentMeta}, on its own so a test can assert just that. */
export function attachmentStatusLabel(attachment: MailAttachment): string {
  switch (attachment.downloadStatus) {
    case 'done':
      return '已下载'
    case 'failed':
      return '下载失败，可重试'
    case 'skipped':
      // B-05 writes the machine token; a reader needs the sentence.
      return attachment.errorMessage === 'too-large'
        ? '内嵌图片过大，未内联'
        : '内嵌图片未能下载'
    case 'pending':
    default:
      return '未下载'
  }
}

/** Whether the attachment row offers a download control at all. */
export function canDownload(attachment: MailAttachment): boolean {
  // `skipped` is B-05's inline-image decision, not a file the user asked for: offering "下载" on
  // the same row the body says is missing would imply the body can be repaired by clicking it.
  return attachment.downloadStatus !== 'skipped'
}

/** Whether the row offers a "reveal in folder" control. */
export function canReveal(attachment: MailAttachment): boolean {
  return attachment.downloadStatus === 'done'
}

/**
 * A header value, shortened for the collapsed panel.
 *
 * The panel is a detail view; a `Received` chain or a signature can be thousands of characters.
 * Truncating in the *renderer* rather than at the source keeps the full value available to a
 * future "copy" affordance, and the ellipsis is what tells the reader it is not the whole thing.
 */
export const HEADER_VALUE_PREVIEW_LENGTH = 200

export function truncateHeader(value: string): string {
  if (value.length <= HEADER_VALUE_PREVIEW_LENGTH) return value
  return `${value.slice(0, HEADER_VALUE_PREVIEW_LENGTH)}…`
}

/**
 * The sender's address part, when the header carries `Name <addr>`.
 *
 * Used for the confirmation dialog's copy, never for addressing: the reply path (§6.3) reads the
 * stored `from_address` and its own identity ladder, not this.
 */
export function addressOf(from: string): string {
  const angled = /<([^<>]*)>\s*$/u.exec(from)
  if (angled !== null) return (angled[1] ?? '').trim()
  return from.trim()
}

/**
 * The body to show when a mail has no HTML part.
 *
 * A `text/plain` body is rendered as preformatted text, never parsed as HTML — a plain-text mail
 * that contains `<img onerror>` is the cheapest attack there is, and the sanitizer is for HTML.
 */
export function textBodyPreview(text: string | null): string {
  if (text === null) return ''
  return text.replace(/\r\n/gu, '\n')
}

/**
 * Whether the detail should say the content did not sync.
 *
 * **Only `failed`.** `partial` deliberately does *not* trigger the notice, and the distinction is
 * already fixed elsewhere in the app: `mail-list-format.ts`'s `syncBadge` says `partial` means
 * "some parts are missing (an inline image that could not be fetched); the body itself is whole,
 * so the row does not need to shout about it". The body is readable in a `partial` mail, so a
 * banner telling the reader to wait for a resync would ask them to wait for something they are
 * already looking at.
 *
 * (An earlier version of this comment claimed `partial` was included with `failed`. It was not —
 * the line below has always been `failed`-only — and a maintainer "fixing" the code to match that
 * sentence would have started warning on every mail with a skipped inline image.)
 */
export function needsResync(syncStatus: 'complete' | 'partial' | 'failed'): boolean {
  return syncStatus === 'failed'
}

/** The copy for that state, or `null` when nothing needs saying. */
export function resyncNotice(syncStatus: 'complete' | 'partial' | 'failed'): string | null {
  if (!needsResync(syncStatus)) return null
  return '这封信的正文没能同步下来。附件列表与发件人信息来自列表数据本身，正文可以在下一轮同步时补齐。'
}
