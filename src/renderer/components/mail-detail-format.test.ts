import { describe, expect, it } from 'vitest'
import {
  HEADER_VALUE_PREVIEW_LENGTH,
  addressOf,
  attachmentLabel,
  attachmentMeta,
  attachmentStatusLabel,
  canDownload,
  canReveal,
  fileExtension,
  formatBytes,
  needsResync,
  resyncNotice,
  textBodyPreview,
  truncateHeader,
} from './mail-detail-format'
import type { MailAttachment } from '../../shared/schemas/mail-detail'

/**
 * B-11's presentation rules.
 *
 * Three of these are claims about the user's data — a file size, a file type, and whether an
 * attachment is downloadable — so they are tested rather than eyeballed. The rest are copy, and
 * they are here because "which of the four download states says what" is the part that rots.
 */
function attachment(overrides: Partial<MailAttachment> = {}): MailAttachment {
  return {
    id: 'att-1',
    filename: 'invoice.pdf',
    contentType: 'application/pdf',
    size: 101_043,
    downloadStatus: 'pending',
    errorMessage: null,
    ...overrides,
  }
}

describe('formatting a size', () => {
  it('uses binary units, because the file properties dialog does', () => {
    // 101043 bytes is "98.7 KB" in Explorer and would be "101 KB" in decimal units. Showing a
    // different number than the file's own properties is how a size stops being trustworthy.
    expect(formatBytes(101_043)).toBe('98.7 KB')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
  })

  it('shows bytes below 1 KiB without a decimal', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(0)).toBe('0 B')
  })

  it('drops the decimal once the number is large enough not to need it', () => {
    expect(formatBytes(10 * 1024)).toBe('10 KB')
    expect(formatBytes(137 * 1024 * 1024)).toBe('137 MB')
  })

  it('scales through MB and GB', () => {
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB')
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3 GB')
  })

  it('answers nothing at all when the sender declared no size', () => {
    // `0 B` would be a claim about a file nobody has measured.
    expect(formatBytes(null)).toBe('')
    expect(formatBytes(Number.NaN)).toBe('')
    expect(formatBytes(-1)).toBe('')
  })
})

describe('the real extension', () => {
  it('answers the upper-cased final extension', () => {
    expect(fileExtension('invoice.pdf')).toBe('PDF')
    expect(fileExtension('photo.jpeg')).toBe('JPEG')
  })

  it('answers only the last extension of a double extension', () => {
    // The ticket asks for the *real* extension; `archive.tar.gz` is a GZ.
    expect(fileExtension('archive.tar.gz')).toBe('GZ')
  })

  it('answers nothing for a dotfile, because the dot is part of the name', () => {
    expect(fileExtension('.gitignore')).toBe('')
    expect(fileExtension('.env.local')).toBe('LOCAL')
  })

  it('answers nothing for a name with no dot or a trailing one', () => {
    expect(fileExtension('README')).toBe('')
    expect(fileExtension('report.')).toBe('')
  })

  it('refuses to call a long dotted name an extension', () => {
    // "Q3 summary without extension" is a name, not a file of type "summary without extension".
    expect(fileExtension('Q3 summary without extension')).toBe('')
    expect(fileExtension('a.verylongextensionindeed')).toBe('')
  })

  it('refuses a non-alphanumeric extension', () => {
    expect(fileExtension('weird.p df')).toBe('')
    expect(fileExtension('weird.p/df')).toBe('')
  })

  it('answers nothing for an empty name', () => {
    expect(fileExtension('')).toBe('')
    expect(fileExtension('   ')).toBe('')
  })
})

describe('an attachment row', () => {
  it('names the file the sender named', () => {
    expect(attachmentLabel(attachment())).toBe('invoice.pdf')
  })

  it('says so when the sender gave no name, instead of inventing one', () => {
    expect(attachmentLabel(attachment({ filename: '' }))).toBe('（未命名附件）')
  })

  it('shows extension, size and state together', () => {
    expect(attachmentMeta(attachment())).toBe('PDF · 98.7 KB · 未下载')
  })

  it('falls back to the declared content type when the name has no extension', () => {
    expect(attachmentMeta(attachment({ filename: 'report', contentType: 'application/pdf' }))).toBe(
      'application/pdf · 98.7 KB · 未下载',
    )
  })

  it('omits the type and the size when neither is known', () => {
    expect(
      attachmentMeta(attachment({ filename: 'report', contentType: null, size: null })),
    ).toBe('未下载')
  })

  it('says a failure can be retried, because the control is there', () => {
    expect(attachmentStatusLabel(attachment({ downloadStatus: 'failed' }))).toBe('下载失败，可重试')
  })

  it('says a skipped inline image is missing, with the reason B-05 recorded', () => {
    expect(
      attachmentStatusLabel(attachment({ downloadStatus: 'skipped', errorMessage: 'too-large' })),
    ).toBe('内嵌图片过大，未内联')
    expect(
      attachmentStatusLabel(attachment({ downloadStatus: 'skipped', errorMessage: 'failed' })),
    ).toBe('内嵌图片未能下载')
  })

  it('offers a download for everything except a skipped inline image', () => {
    // `skipped` belongs to the archived body, not to the user's files: offering a download on that
    // row would imply clicking it repairs the body.
    expect(canDownload(attachment({ downloadStatus: 'pending' }))).toBe(true)
    expect(canDownload(attachment({ downloadStatus: 'failed' }))).toBe(true)
    expect(canDownload(attachment({ downloadStatus: 'done' }))).toBe(true)
    expect(canDownload(attachment({ downloadStatus: 'skipped' }))).toBe(false)
  })

  it('offers reveal only once the bytes are on disk', () => {
    expect(canReveal(attachment({ downloadStatus: 'done' }))).toBe(true)
    expect(canReveal(attachment({ downloadStatus: 'pending' }))).toBe(false)
    expect(canReveal(attachment({ downloadStatus: 'failed' }))).toBe(false)
  })
})

describe('raw header values', () => {
  it('shortens a value that would swamp the panel', () => {
    const long = 'v=1; '.repeat(200)
    const shown = truncateHeader(long)

    expect(shown.length).toBe(HEADER_VALUE_PREVIEW_LENGTH + 1)
    expect(shown.endsWith('…')).toBe(true)
  })

  it('leaves a short value exactly as it was', () => {
    expect(truncateHeader('<m1@example.test>')).toBe('<m1@example.test>')
  })
})

describe('the sender address', () => {
  it('takes the address out of Name <addr>', () => {
    expect(addressOf('Ada Lovelace <ada@example.test>')).toBe('ada@example.test')
  })

  it('answers a bare address unchanged', () => {
    expect(addressOf('ada@example.test')).toBe('ada@example.test')
  })
})

describe('a mail with no HTML part', () => {
  it('normalises CRLF so a Windows-authored plain body does not double-space', () => {
    expect(textBodyPreview('a\r\nb\r\nc')).toBe('a\nb\nc')
  })

  it('answers empty for no body at all', () => {
    expect(textBodyPreview(null)).toBe('')
  })
})

describe('the resync notice', () => {
  it('says something only when the content actually did not arrive', () => {
    expect(needsResync('failed')).toBe(true)
    expect(resyncNotice('failed')).toContain('没能同步')
    // A complete mail must not carry a notice: it would tell the user to wait for something that
    // is already there.
    expect(needsResync('complete')).toBe(false)
    expect(resyncNotice('complete')).toBeNull()
  })
})
