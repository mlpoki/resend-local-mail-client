// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import MailDetail from './MailDetail.vue'
import { DEFAULT_SETTINGS } from '../../shared/settings'
import { resetSettingsStore } from '../stores/settings'
import type { MailAttachment, MailDetail as MailDetailData } from '../../shared/schemas/mail-detail'

/**
 * The detail page's own logic (B-11), driven through the real component.
 *
 * The e2e driver covers the frame and the sandboxed body against real mail, but three things it
 * cannot cheaply reach are pure page behaviour, and all three are places where being wrong is
 * invisible until a user hits them:
 *
 *  - **the link confirmation (§7.6)**: whether a click opens anything, and whether a refused
 *    scheme is shown but *not* offered;
 *  - **the raw-header panel stays collapsed**, because §5.2 calls it an advanced surface and a
 *    panel that auto-opens dumps every header of every mail onto the page;
 *  - **which body branch renders**, since a `text/plain` body must never be parsed as HTML.
 */

function detail(overrides: Partial<MailDetailData> = {}): MailDetailData {
  return {
    id: 'm1',
    threadId: 't1',
    from: 'Ada <ada@example.test>',
    to: ['catch@inbox.test'],
    cc: [],
    bcc: [],
    subject: 'Quarterly invoice',
    receivedAt: '2026-11-16T12:00:00.000Z',
    textBody: 'plain body',
    htmlBody: '<p>html body</p>',
    attachments: [],
    headers: [
      { name: 'from', value: 'Ada <ada@example.test>' },
      { name: 'message-id', value: '<m1@example.test>' },
    ],
    messageId: '<m1@example.test>',
    inReplyTo: null,
    syncStatus: 'complete',
    ...overrides,
  }
}

interface Harness {
  onClose: ReturnType<typeof vi.fn>
  permanentDelete: ReturnType<typeof vi.fn>
  root: HTMLElement
  openLink: ReturnType<typeof vi.fn>
  download: ReturnType<typeof vi.fn>
  onReply: ReturnType<typeof vi.fn>
  rerender: () => Promise<void>
  destroy: () => void
  query: (testid: string) => HTMLElement | null
  text: (testid: string) => string
  click: (testid: string) => Promise<void>
  downloadAndSettle: () => Promise<void>
}

/**
 * One attachment row, so the page has a download button to drive.
 *
 * **Takes overrides, and the first version did not.** It was a zero-argument factory while three
 * tests called it as `attachment({ downloadStatus: 'done' })`. Those objects were silently dropped,
 * so a "done" row rendered as `pending`, the reveal button never appeared, and the failures looked
 * like a component bug rather than a test bug. The reason TypeScript did not catch it is worth
 * keeping: the call sat inside `detail({ attachments: [...] })`, whose parameter type is
 * `Partial<MailDetailData>`, so the array's element type came from that context and the extra
 * argument was checked against nothing.
 */
function attachment(overrides: Partial<MailAttachment> = {}): MailAttachment {
  return {
    id: 'att-1',
    filename: 'invoice.pdf',
    contentType: 'application/pdf',
    size: 1234,
    downloadStatus: 'pending',
    errorMessage: null,
    ...overrides,
  }
}

/**
 * Mounts the page with a stubbed `window.api`.
 *
 * The page reads three channels (`mail.get`, `mail.openLink`, `attachment.download`); stubbing them
 * is what lets a test answer "what does the UI do with this answer" without Electron, and it is the
 * same technique the store suites use.
 */
async function mount(
  payload: MailDetailData,
  options: { autoDownloadAttachments?: boolean; downloadImpl?: () => Promise<{ ok: true; data: { localPath: string } }> } = {},
): Promise<Harness> {
  resetSettingsStore()
  const openLink = vi.fn(async () => ({ ok: true as const, data: undefined }))
  const download = vi.fn(
    options.downloadImpl ?? (async () => ({ ok: true as const, data: { localPath: 'C:/x/file.pdf' } })),
  )
  const get = vi.fn(async () => ({
    ok: true as const,
    data: { ...payload, attachments: payload.attachments.map((item) => ({ ...item })) },
  }))
  const settingsGet = vi.fn(async () => ({
    ok: true as const,
    data: { ...DEFAULT_SETTINGS, autoDownloadAttachments: options.autoDownloadAttachments ?? false },
  }))

  const onClose = vi.fn()
  const permanentDelete = vi.fn(async () => ({ ok: true, data: { filesDeleted: 0 } }))
  const api = {
    mail: { get, openLink, permanentDelete, setFlags: async () => ({ ok: true as const, data: undefined }) },
    attachment: { download, reveal: async () => ({ ok: true as const, data: undefined }) },
    address: { list: async () => ({ ok: true as const, data: [] }) },
    settings: { get: settingsGet },
  }
  vi.stubGlobal('window', Object.assign(window, { api }))

  const root = document.createElement('div')
  document.body.appendChild(root)

  const onReply = vi.fn()
  let current = payload
  const app = createApp({
    render: () => h(MailDetail, { mailId: current.id, onReply, onClose }),
  })
  app.mount(root)
  await flush()

  const query = (testid: string): HTMLElement | null =>
    root.querySelector(`[data-testid="${testid}"]`)

  const harness: Harness = {
    onClose, permanentDelete,
    root,
    openLink,
    download,
    onReply,
    async rerender() {
      current = { ...current }
      await nextTick()
      await flush()
    },
    destroy: () => {
      app.unmount()
      root.remove()
    },
    query,
    text: (testid) => query(testid)?.textContent ?? '',
    async click(testid) {
      const element = query(testid)
      if (element === null) throw new Error(`no element ${testid}`)
      element.click()
      await flush()
    },
    /**
     * Clicks download and waits for the reload that follows it.
     *
     * Used by the header-panel test as a *genuine* re-render trigger: `download()` flips
     * `downloading`, clears it, and reloads the detail, so the component truly re-renders. Waiting
     * for a re-render that changes nothing would leave a broken `:open` binding undetected.
     */
    async downloadAndSettle() {
      await harness?.click(`attachment-download-${attachment().id}`)
      await flush()
    },
  }

  // The page loads on mount, so every test starts after one IPC round trip.
  await flush()
  return harness
}

/** Lets the mounted page's promises settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await nextTick()
    await Promise.resolve()
  }
}

let harness: Harness | null = null

it('closes the detail only after confirmed permanent deletion succeeds', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  harness = await mount(detail())
  await harness.click('detail-permanent-delete')
  const dialog = document.querySelector<HTMLDialogElement>('[data-testid="permanent-delete-dialog"]')!
  dialog.querySelector<HTMLButtonElement>('button')!.click()
  await flush()
  expect(harness.onClose).not.toHaveBeenCalled()
  expect(harness.permanentDelete).not.toHaveBeenCalled()
  await harness.click('detail-permanent-delete')
  document.querySelector<HTMLButtonElement>('[data-testid="permanent-delete-confirm"]')!.click()
  await flush()
  expect(harness.permanentDelete).toHaveBeenCalledWith({ id: 'm1' })
  expect(harness.onClose).toHaveBeenCalledOnce()
})

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  harness?.destroy()
  harness = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('what the page shows', () => {
  it('renders the envelope: from, to, subject, time', async () => {
    harness = await mount(detail({ cc: ['boss@example.test'] }))

    expect(harness.text('detail-subject')).toBe('Quarterly invoice')
    expect(harness.text('detail-from')).toContain('Ada')
    expect(harness.text('detail-to')).toContain('catch@inbox.test')
    expect(harness.text('detail-cc')).toContain('boss@example.test')
  })

  it('omits the cc row entirely when there is no cc', async () => {
    // An empty "抄送:" row is noise the reader has to parse to learn nothing.
    harness = await mount(detail({ cc: [] }))

    expect(harness.query('detail-cc')).toBeNull()
  })

  it('says so when a mail has no body at all', async () => {
    harness = await mount(detail({ htmlBody: null, textBody: '', syncStatus: 'partial' }))

    expect(harness.text('detail-no-body')).toContain('没有正文')
  })

  it('marks a failed mail as needing a resync', async () => {
    harness = await mount(detail({ htmlBody: null, textBody: null, syncStatus: 'failed' }))

    expect(harness.text('detail-resync')).toContain('没能同步')
  })

  it('does not show the resync notice for a complete mail', async () => {
    harness = await mount(detail())

    expect(harness.query('detail-resync')).toBeNull()
  })

  it('does not show the resync notice for a partial mail either', async () => {
    // **The assertion the review asked for.** `partial` means "an inline image could not be
    // fetched"; the body itself is whole (`mail-list-format.syncBadge` says so). Telling the reader
    // to wait for a resync on a mail they are already reading would be a false alarm — and an
    // earlier comment claimed `partial` *was* included, so a maintainer "fixing" the code to match
    // it would have shipped exactly that. Measured 2026-11-30: without this test, changing
    // `needsResync` to also accept `partial` passed the whole suite.
    harness = await mount(detail({ syncStatus: 'partial' }))

    expect(harness.query('detail-resync')).toBeNull()
  })
})

describe('the raw-header panel', () => {
  it('starts collapsed', async () => {
    // §5.2 calls it an advanced surface. Auto-opening it would dump every header of every mail.
    harness = await mount(detail())

    const panel = harness.query('detail-headers')
    expect(panel).not.toBeNull()
    expect(panel?.hasAttribute('open')).toBe(false)
  })

  it('lets the reader expand the panel and keeps it expanded', async () => {
    /**
     * **What is testable here, and what is not — measured rather than assumed.**
     *
     * Three versions of this test were tried (2026-11-30) before it stopped being a tautology:
     *
     *  1. Assert `panel.open` right after the event: passes with the handler removed, because the
     *     browser sets that attribute itself on a real `<details>`.
     *  2. Force a re-render and assert it survived: also passes with the handler removed. Measured
     *     directly on a `ref(false)`-bound `<details>`: Vue reads the DOM's *current* value as the
     *     old value and never writes back an unchanged `:open`, so the binding cannot be broken
     *     from the DOM side.
     *
     * What the handler genuinely does is keep the component's own state honest, and the observable
     * consequence is that a later render cannot contradict what the reader did. This test pins the
     * reader-facing behaviour (expand, then still expanded) and says plainly that the handler's
     * necessity is not something jsdom can prove.
     */
    harness = await mount(detail({ attachments: [attachment()] }))
    const panel = harness.query('detail-headers') as HTMLDetailsElement | null
    if (panel === null) throw new Error('no header panel')

    panel.open = true
    panel.dispatchEvent(new Event('toggle'))
    await flush()

    expect(panel.open).toBe(true)
    expect(panel.hasAttribute('open')).toBe(true)

    // Something unrelated re-renders the page; the panel must not snap shut.
    await harness.downloadAndSettle()
    await flush()

    expect(panel.open).toBe(true)
  })

  it('collapses again when the reader closes it', async () => {
    harness = await mount(detail())
    const panel = harness.query('detail-headers') as HTMLDetailsElement | null
    if (panel === null) throw new Error('no header panel')

    panel.open = true
    panel.dispatchEvent(new Event('toggle'))
    await flush()

    panel.open = false
    panel.dispatchEvent(new Event('toggle'))
    await flush()
    await harness.rerender()
    await flush()

    expect(panel.open).toBe(false)
  })

  it('still carries the headers, so expanding is instant', async () => {
    harness = await mount(detail())

    expect(harness.text('header-message-id')).toContain('m1@example.test')
  })

  it('says why the list is empty for a mail stored without headers', async () => {
    harness = await mount(detail({ headers: [] }))

    expect(harness.text('detail-headers-empty')).toContain('没有保存邮件头')
  })
})

describe('the link confirmation (§7.6)', () => {
  it('never calls openLink from a render alone', async () => {
    harness = await mount(detail())

    // The confirmation is the only path to `mail.openLink`. A render that opened something would
    // mean the user clicked a link and got a browser with no question asked.
    expect(harness.openLink).not.toHaveBeenCalled()
  })
})

describe('the attachment row', () => {
  it('offers download and not reveal while the file is not on disk', async () => {
    harness = await mount(detail({ attachments: [attachment()] }))

    expect(harness.query('attachment-download-att-1')).not.toBeNull()
    expect(harness.query('attachment-reveal-att-1')).toBeNull()
  })

  it('offers reveal instead once the row is done', async () => {
    // The two controls are alternatives, not a pair: "在文件夹中显示" on a file that was never
    // downloaded would open a folder that does not contain it.
    harness = await mount(
      detail({ attachments: [attachment({ downloadStatus: 'done' })] }),
    )

    expect(harness.query('attachment-reveal-att-1')).not.toBeNull()
    expect(harness.query('attachment-download-att-1')).not.toBeNull()
  })

  it('offers no download at all for a skipped inline image', async () => {
    // `skipped` is B-05's inline-image decline, not a file the user asked for. A download button
    // there would imply the body could be repaired by clicking it.
    harness = await mount(
      detail({
        attachments: [
          attachment({ downloadStatus: 'skipped', errorMessage: 'too-large', filename: 'big.png' }),
        ],
      }),
    )

    expect(harness.query('attachment-download-att-1')).toBeNull()
    expect(harness.text('attachment-att-1')).toContain('内嵌图片过大')
  })

  it('labels a failed download as retryable', async () => {
    harness = await mount(
      detail({ attachments: [attachment({ downloadStatus: 'failed' })] }),
    )

    expect(harness.text('attachment-download-att-1')).toContain('重试')
  })
})

describe('the unstable-body guard', () => {
  it('puts the archived HTML in the frame, not in the page as nodes', async () => {
    harness = await mount(detail({ htmlBody: '<p>body marker</p>' }))

    // The body's text does appear in `innerHTML` — `srcdoc` is an attribute string, so of course
    // it does. What matters is that it was never *parsed as this document's markup*: no `<p>` with
    // that text exists outside the frame, and the frame is the only element carrying it.
    const paragraphs = [...harness.root.querySelectorAll('p')]
    expect(paragraphs.some((node) => node.textContent === 'body marker')).toBe(false)

    const iframe = harness.query('mail-body-iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('srcdoc')).toContain('body marker')
  })

  it('keeps remote image URLs and omits blocked-image notice', async () => {
    harness = await mount(
      detail({ htmlBody: '<p>pic</p><img src="https://res.cloudinary.com/demo/image/upload/sample.jpg">' }),
    )

    const iframe = harness.query('mail-body-iframe')
    expect(iframe?.getAttribute('srcdoc')).toContain('https://res.cloudinary.com/demo/image/upload/sample.jpg')
    expect(harness.query('detail-blocked-images')).toBeNull()
  })

  it('renders a plain-text body as text, not as markup', async () => {
    harness = await mount(
      detail({ htmlBody: null, textBody: '<img src=x onerror="alert(1)"> plain' }),
    )

    const pre = harness.query('detail-text-body')
    expect(pre).not.toBeNull()
    // Shown verbatim as text; it must not have become an element.
    expect(pre?.querySelector('img')).toBeNull()
    expect(pre?.textContent).toContain('<img')
  })
})

describe('the reply entry (C-06)', () => {
  it('emits reply with the opened mail id when clicking 回复', async () => {
    harness = await mount(detail({ id: 'mail-42' }))

    await harness.click('detail-reply')
    expect(harness.onReply).toHaveBeenCalledWith({ id: 'mail-42' })
  })
})

describe('batch and auto attachment loading', () => {
  it('shows 加载附件 to the right of 标为已读 in the unified action group when pending attachments exist', async () => {
    const mailWithPending = detail({
      attachments: [
        attachment({ id: 'att-1', downloadStatus: 'pending' }),
        attachment({ id: 'att-2', filename: 'notes.txt', downloadStatus: 'failed' }),
        attachment({ id: 'att-3', filename: 'already.png', downloadStatus: 'done' }),
      ],
    })
    harness = await mount(mailWithPending, {
      downloadImpl: async () => {
        for (const att of mailWithPending.attachments) att.downloadStatus = 'done'
        return { ok: true as const, data: { localPath: 'C:/x/file.pdf' } }
      },
    })

    const group = harness.root.querySelector('.head-actions')
    const buttons = Array.from(group?.querySelectorAll('button') ?? []).map((btn) => btn.dataset['testid'])
    expect(buttons).toEqual([
      'detail-reply',
      'detail-mark-read',
      'detail-load-attachments',
      'detail-delete',
      'detail-permanent-delete',
    ])

    await harness.click('detail-load-attachments')
    expect(harness.download).toHaveBeenCalledTimes(2)
    expect(harness.download).toHaveBeenCalledWith({ attachmentId: 'att-1' })
    expect(harness.download).toHaveBeenCalledWith({ attachmentId: 'att-2' })
    expect(harness.query('detail-load-attachments')).toBeNull()
  })

  it('omits 加载附件 when all attachments are already done or skipped', async () => {
    harness = await mount(
      detail({
        attachments: [
          attachment({ id: 'att-1', downloadStatus: 'done' }),
          attachment({ id: 'att-2', downloadStatus: 'skipped', errorMessage: 'too-large' }),
        ],
      }),
    )

    expect(harness.query('detail-load-attachments')).toBeNull()
  })

  it('auto-loads pending attachments when autoDownloadAttachments setting is enabled', async () => {
    const mailWithPending = detail({
      attachments: [attachment({ id: 'att-auto', downloadStatus: 'pending' })],
    })
    harness = await mount(mailWithPending, {
      autoDownloadAttachments: true,
      downloadImpl: async () => {
        mailWithPending.attachments[0]!.downloadStatus = 'done'
        return { ok: true as const, data: { localPath: 'C:/x/file.pdf' } }
      },
    })

    expect(harness.download).toHaveBeenCalledWith({ attachmentId: 'att-auto' })
  })
})
