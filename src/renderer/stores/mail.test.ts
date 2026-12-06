import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The mail store is the only thing that turns `mail.list` / `address.list` / `mail.setFlags`
 * into what the list shows, and it owns B-12's optimistic update.
 *
 * It sits under `src/` because `tests/` typechecks without DOM libs (`window`).
 *
 * What is worth pinning, each found by asking "what would the user see if this went wrong":
 *
 *  - **A flag applies before the reply arrives.** That is the whole point of "即时生效";
 *    a store that waited would make every click feel like a network round trip.
 *  - **A failed write rolls the row back to its previous value, not to `false`.** The
 *    second is the easy bug and it is indistinguishable from a successful clear.
 *  - **The rollback reports the code the main process chose.** `DATABASE_ERROR` has its own
 *    copy in `describeCode`; an `UNKNOWN_ERROR` would tell the user the wrong thing.
 *  - **A failed *read* keeps the last good page.** Blanking the list on a transient error
 *    reads as "your mail is gone".
 *  - **Changing a filter resets the cursor.** Otherwise page two of the new view resumes at
 *    a position minted for the old one — which the main process refuses, so the user would
 *    see an error instead of their mail.
 */
type Api = NonNullable<Window['api']>

interface ListRow {
  id: string
  from: string
  subject: string
  snippet: string
  receivedAt: string
  isRead: boolean
  isStarred: boolean
  isArchived: boolean
  syncStatus: 'complete' | 'partial' | 'failed'
}

function row(overrides: Partial<ListRow> = {}): ListRow {
  return {
    id: 'm0',
    from: 'sender@example.test',
    subject: 'subject',
    snippet: 'body',
    receivedAt: '2026-11-16T12:00:00.000Z',
    isRead: false,
    isStarred: false,
    isArchived: false,
    syncStatus: 'complete',
    ...overrides,
  }
}

function page(rows: ListRow[], nextCursor: string | null = null) {
  return {
    ok: true as const,
    data: { rows, nextCursor, total: rows.length, unreadTotal: rows.filter((r) => !r.isRead).length },
  }
}

function failure(code: string, message = 'failed') {
  return { ok: false as const, error: { code, message } }
}

/** The default list reply: one row, no next page. */
const defaultList = () => Promise.resolve(page([row()]))

function fakeApi(
  overrides: { list?: () => Promise<unknown>; setFlags?: () => Promise<unknown>; addresses?: () => Promise<unknown> } = {},
) {
  const list = vi.fn(overrides.list ?? defaultList)
  const setFlags = vi.fn(overrides.setFlags ?? (async () => ({ ok: true as const, data: undefined })))
  const addresses = vi.fn(overrides.addresses ?? (async () => ({ ok: true as const, data: [] })))
  const api = {
    mail: { list, setFlags },
    address: { list: addresses },
  } as unknown as Api
  return { api, list, setFlags, addresses }
}

async function loadStore(api: Api) {
  vi.resetModules()
  vi.stubGlobal('window', { api })
  const alerts = await import('./runtime-alert')
  const mail = await import('./mail')
  return { ...alerts, ...mail }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('loading a page', () => {
  it('asks for the inbox with no filters by default', async () => {
    const fake = fakeApi()
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()

    expect(fake.list).toHaveBeenCalledWith({ folder: 'inbox', limit: 20 })
    expect(store.rows.value).toHaveLength(1)
    expect(store.loaded.value).toBe(true)
  })

  it('sends the filter, the address and the search text together', async () => {
    const fake = fakeApi()
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    store.setAddress('a@inbox.test')
    store.setQuery('发票')
    await store.refresh()

    expect(fake.list).toHaveBeenLastCalledWith({
      folder: 'inbox',
      limit: 20,
      address: 'a@inbox.test',
      query: '发票',
    })
  })

  it('omits an empty address and an empty query rather than sending blanks', async () => {
    const fake = fakeApi()
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    store.setAddress('   ')
    store.setQuery('  ')
    await store.refresh()

    // A whitespace filter sent as `address: ''` would fail the schema and surface as an
    // error for a field the user never filled in.
    expect(fake.list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20 })
  })

  it('keeps the last good page when the read fails', async () => {
    const fake = fakeApi({
      list: vi
        .fn()
        .mockResolvedValueOnce(page([row({ id: 'm0' })]))
        .mockResolvedValueOnce(failure('DATABASE_ERROR')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    await store.refresh()

    expect(store.rows.value.map((r) => r.id)).toEqual(['m0'])
    // The failure is reported, but not as an empty archive: that would read as data loss.
    expect(store.error.value?.code).toBe('DATABASE_ERROR')
    expect(store.rows.value).toHaveLength(1)
  })

  it('tells an empty inbox apart from a list that has not loaded', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([])) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    expect(store.loaded.value).toBe(false)
    await store.refresh()
    // "Empty" is a claim that may only be made after a successful read.
    expect(store.loaded.value).toBe(true)
    expect(store.rows.value).toEqual([])
  })
})

describe('paging', () => {
  it.each([
    ['softDelete', 'inbox'], ['restore', 'trash'], ['permanentDelete', 'unread'],
  ] as const)('refills after %s and refreshes the address counts', async (action, folder) => {
    const fake = fakeApi()
    const write = vi.fn(async () => ({ ok: true, data: {} }))
    Object.assign(fake.api.mail, { [action]: write })
    fake.list.mockResolvedValueOnce(page([row({ id: 'a' })], 'after-a'))
      .mockResolvedValueOnce(page([row({ id: 'b' })], 'after-b'))
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    store.setFolder(folder)
    await store.refresh()
    await store[action]('a')
    expect(write).toHaveBeenCalledWith({ id: 'a' })
    expect(fake.addresses).toHaveBeenCalledTimes(2)
    expect(store.rows.value.map((r) => r.id)).toEqual(['b'])
    await store.nextPage()
    expect(fake.list).toHaveBeenLastCalledWith({ folder, limit: 20, cursor: 'after-b' })
  })

  it('discards an older refill that completes after a newer removal', async () => {
    const fake = fakeApi()
    let finish!: (reply: ReturnType<typeof page>) => void
    let started!: () => void
    const reading = new Promise<void>((resolve) => { started = resolve })
    fake.list.mockResolvedValueOnce(page([row({ id: 'a' }), row({ id: 'b' })]))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; started() }))
      .mockResolvedValueOnce(page([row({ id: 'c' })]))
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    const first = store.setArchived('a', true)
    await reading
    await store.setArchived('b', true)
    finish(page([row({ id: 'b' }), row({ id: 'c' })], 'obsolete'))
    await first
    expect(store.rows.value.map((r) => r.id)).toEqual(['c'])
    expect(store.hasNextPage.value).toBe(false)
  })

  it('refills from the current cursor and steps back when the last page empties', async () => {
    const fake = fakeApi()
    fake.list.mockResolvedValueOnce(page([row({ id: 'a' })], 'after-a'))
      .mockResolvedValueOnce(page([row({ id: 'b' })], 'after-b'))
      .mockResolvedValueOnce(page([row({ id: 'c' })]))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([row({ id: 'a' })]))
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    await store.nextPage()
    await store.setArchived('b', true)
    expect(fake.list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20, cursor: 'after-a' })
    expect(store.rows.value.map((r) => r.id)).toEqual(['c'])
    expect(store.hasNextPage.value).toBe(false)
    await store.setArchived('c', true)
    expect(store.pageIndex.value).toBe(1)
    expect(store.rows.value.map((r) => r.id)).toEqual(['a'])
  })

  it('appends the next page and remembers the cursor', async () => {
    const fake = fakeApi({
      list: vi
        .fn()
        .mockResolvedValueOnce(page([row({ id: 'm0' })], 'cursor-1'))
        .mockResolvedValueOnce(page([row({ id: 'm1' })], null)),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    expect(store.hasMore.value).toBe(true)

    await store.loadMore()

    expect(fake.list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20, cursor: 'cursor-1' })
    expect(store.rows.value.map((r) => r.id)).toEqual(['m0', 'm1'])
    expect(store.hasMore.value).toBe(false)
  })

  it('ignores loadMore before the first page has arrived', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([], null)) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.loadMore()

    // Nothing to continue from; calling with `cursor: undefined` would be a first-page read
    // mislabelled as a continuation.
    expect(fake.list).not.toHaveBeenCalled()
  })

  it('resets the cursor when the filter changes', async () => {
    const fake = fakeApi({
      list: vi
        .fn()
        .mockResolvedValueOnce(page([row({ id: 'm0' })], 'cursor-1'))
        .mockResolvedValueOnce(page([row({ id: 'm9' })], null)),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    store.setFolder('starred')
    await store.refresh()

    // A cursor from the inbox view would be refused by the main process, so the store must
    // not carry it across — the second call names no cursor at all.
    expect(fake.list).toHaveBeenLastCalledWith({ folder: 'starred', limit: 20 })
    expect(store.rows.value.map((r) => r.id)).toEqual(['m9'])
  })

  it('drops the old rows when the filter changes, instead of merging two views', async () => {
    const fake = fakeApi({
      list: vi
        .fn()
        .mockResolvedValueOnce(page([row({ id: 'm0' })]))
        .mockResolvedValueOnce(page([row({ id: 'm9' })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    store.setFolder('archived')
    await store.refresh()

    expect(store.rows.value.map((r) => r.id)).toEqual(['m9'])
  })
})

describe('optimistic flags', () => {
  it('applies a star before the reply arrives', async () => {
    let resolve: (value: unknown) => void = () => {}
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isStarred: false })])),
      setFlags: vi.fn(() => new Promise((done) => (resolve = done))),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    const pending = store.setStarred('m0', true)

    // Before the write resolves, the row already reads as starred: that is "即时生效".
    expect(store.rows.value[0]?.isStarred).toBe(true)

    resolve({ ok: true as const, data: undefined })
    await pending
    expect(store.rows.value[0]?.isStarred).toBe(true)
  })

  it('drops the unread count when a mail is marked read', async () => {
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isRead: false }), row({ id: 'm1' })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    expect(store.unreadTotal.value).toBe(2)

    await store.setRead('m0', true)

    expect(store.rows.value.find((r) => r.id === 'm0')?.isRead).toBe(true)
    expect(store.unreadTotal.value).toBe(1)
  })

  it('puts it back when a mail is marked unread again', async () => {
    // The review's finding: the first version only ever decremented, so marking read then
    // unread left the header one short forever.
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isRead: true }), row({ id: 'm1' })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    expect(store.unreadTotal.value).toBe(1)

    await store.setRead('m0', false)

    expect(store.unreadTotal.value).toBe(2)
  })

  it('drops an unread mail from both counts when it is archived out of the inbox', async () => {
    // The review's other finding: archiving an unread mail decremented `total` but not
    // `unreadTotal`, so the header claimed one more unread than the inbox held.
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isRead: false }), row({ id: 'm1', isRead: true })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    fake.list.mockResolvedValueOnce(page([row({ id: 'm1', isRead: true })]))
    expect(store.total.value).toBe(2)
    expect(store.unreadTotal.value).toBe(1)

    await store.setArchived('m0', true)

    expect(store.total.value).toBe(1)
    expect(store.unreadTotal.value).toBe(0)
  })

  it('keeps both counts equal to what the remaining rows say', async () => {
    // A cross-check rather than a rule: whatever the arithmetic, the header must agree with
    // the list it is describing.
    const fake = fakeApi({
      list: vi.fn(async () =>
        page([
          row({ id: 'm0', isRead: false }),
          row({ id: 'm1', isRead: false }),
          row({ id: 'm2', isRead: true }),
        ]),
      ),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    await store.setRead('m0', true)
    await store.setArchived('m1', true)
    await store.setStarred('m2', true)

    expect(store.total.value).toBe(store.rows.value.length)
    expect(store.unreadTotal.value).toBe(store.rows.value.filter((r) => !r.isRead).length)
  })

  it('removes an archived mail from the inbox and puts it back on failure', async () => {
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0' }), row({ id: 'm1' })])),
      setFlags: vi.fn(async () => failure('DATABASE_ERROR')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    await store.setArchived('m0', true)

    // It left the list immediately, then came back when the write failed.
    expect(store.rows.value.map((r) => r.id)).toEqual(['m0', 'm1'])
    expect(store.rows.value[0]?.isArchived).toBe(false)
  })

  it('removes an unarchived mail from the archive view too', async () => {
    // The review's finding: the first version only dropped rows from `inbox`, so un-archiving
    // while the archive was open left a row on screen that no longer belonged there.
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isArchived: true })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    store.setFolder('archived')
    await store.refresh()
    fake.list.mockResolvedValueOnce(page([]))

    await store.setArchived('m0', false)

    expect(store.rows.value).toEqual([])
    expect(store.total.value).toBe(0)
  })

  it('removes an unstarred mail from the starred view', async () => {
    // The same rule for the third flag: leaving a view is a property of the view, not of
    // which button was pressed.
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isStarred: true })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    store.setFolder('starred')
    await store.refresh()
    fake.list.mockResolvedValueOnce(page([]))

    await store.setStarred('m0', false)

    expect(store.rows.value).toEqual([])
  })

  it('removes a mail from the unread view once marked read and rolls back on failure', async () => {
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isRead: false }), row({ id: 'm1', isRead: false })])),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    store.setFolder('unread')
    await store.refresh()
    fake.list.mockResolvedValueOnce(page([row({ id: 'm1' })]))

    await store.setRead('m0', true)
    expect(store.rows.value.map((r) => r.id)).toEqual(['m1'])
    expect(store.total.value).toBe(1)
    expect(store.unreadTotal.value).toBe(1)

    fake.setFlags.mockResolvedValueOnce(failure('DATABASE_ERROR'))
    await store.setRead('m1', true)
    expect(store.rows.value.map((r) => r.id)).toEqual(['m1'])
    expect(store.rows.value[0]?.isRead).toBe(false)
  })

  it('rolls back to the previous value, not to false', async () => {
    // A mail that was *already* starred and whose unstar fails must come back starred.
    const fake = fakeApi({
      list: vi.fn(async () => page([row({ id: 'm0', isStarred: true })])),
      setFlags: vi.fn(async () => failure('DATABASE_ERROR')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    await store.setStarred('m0', false)

    // Rolling back to `false` would look exactly like success.
    expect(store.rows.value[0]?.isStarred).toBe(true)
  })

  it('reports the failure code the main process chose', async () => {
    const fake = fakeApi({
      list: vi.fn(async () => page([row()])),
      setFlags: vi.fn(async () => failure('DATABASE_ERROR', 'boom')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    const outcome = await store.setStarred('m0', true)

    expect(outcome).toEqual({ ok: false, code: 'DATABASE_ERROR' })
    // §8 gives this code its own copy pointing at the log path; a generic message would
    // drop the one actionable part.
    expect(store.actionError.value).toContain('logs')
  })

  it('keeps the flag when the write succeeds', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([row()])) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    const outcome = await store.setRead('m0', true)

    expect(outcome).toEqual({ ok: true })
    expect(store.actionError.value).toBeNull()
    expect(store.rows.value[0]?.isRead).toBe(true)
  })

  it('does not optimistically apply an archive while the inbox keeps the row', async () => {
    // `starred` spans archived mail: archiving must not remove the row from that view.
    const fake = fakeApi({ list: vi.fn(async () => page([row({ id: 'm0', isStarred: true })])) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    store.setFolder('starred')
    await store.refresh()

    await store.setArchived('m0', true)

    expect(store.rows.value.map((r) => r.id)).toEqual(['m0'])
    expect(store.rows.value[0]?.isArchived).toBe(true)
  })

  it('ignores a click on a row that is no longer in the list', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([row({ id: 'm0' })])) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    // A stale click from a row removed by a poll: no row to update, and no write to send.
    const outcome = await store.setRead('gone', true)

    expect(outcome).toEqual({ ok: true })
    expect(fake.setFlags).not.toHaveBeenCalled()
  })
})

describe('marking a page read', () => {
  it('marks every unread row on screen and drops the unread count by that many', async () => {
    const fake = fakeApi({
      list: vi.fn(async () =>
        page([
          row({ id: 'm0', isRead: false }),
          row({ id: 'm1', isRead: false }),
          row({ id: 'm2', isRead: true }),
        ]),
      ),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    expect(store.unreadTotal.value).toBe(2)

    const outcome = await store.markPageRead()

    expect(outcome).toEqual({ ok: true, marked: 2, failed: 0 })
    expect(store.rows.value.every((entry) => entry.isRead)).toBe(true)
    expect(store.unreadTotal.value).toBe(0)
    // One write per row, and none for the row that was already read.
    expect(fake.setFlags).toHaveBeenCalledTimes(2)
    expect(fake.setFlags).toHaveBeenCalledWith({ id: 'm0', isRead: true })
    expect(fake.setFlags).toHaveBeenCalledWith({ id: 'm1', isRead: true })
  })

  it('does nothing when the page is already all read', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([row({ id: 'm0', isRead: true })])) })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    const outcome = await store.markPageRead()

    // No writes at all: a no-op should not look like activity, and each write is audited.
    expect(outcome).toEqual({ ok: true, marked: 0, failed: 0 })
    expect(fake.setFlags).not.toHaveBeenCalled()
  })

  it('keeps the rows that succeeded when one write fails', async () => {
    // A page is many writes, so a partial failure is the realistic outcome. Rolling the whole
    // page back would un-read mail that really was marked, which is worse than a half-applied
    // result the user can see.
    const fake = fakeApi({
      list: vi.fn(async () =>
        page([row({ id: 'm0', isRead: false }), row({ id: 'm1', isRead: false })]),
      ),
      setFlags: vi
        .fn()
        .mockResolvedValueOnce({ ok: true as const, data: undefined })
        .mockResolvedValueOnce(failure('DATABASE_ERROR')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()

    const outcome = await store.markPageRead()

    expect(outcome).toMatchObject({ ok: false, marked: 1, failed: 1 })
    expect(store.rows.value.find((entry) => entry.id === 'm0')?.isRead).toBe(true)
    // The failed one is back to unread, so the list agrees with the archive.
    expect(store.rows.value.find((entry) => entry.id === 'm1')?.isRead).toBe(false)
    expect(store.actionError.value).toContain('logs')
  })
})

describe('address chips', () => {
  it('loads the address list and keeps the last one on failure', async () => {
    const fake = fakeApi({
      addresses: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true as const,
          data: [{ address: 'a@inbox.test', count: 2, lastReceivedAt: '2026-11-16T12:00:00.000Z' }],
        })
        .mockResolvedValueOnce(failure('UNKNOWN_ERROR')),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refreshAddresses()
    expect(store.addresses.value).toHaveLength(1)

    await store.refreshAddresses()
    expect(store.addresses.value).toHaveLength(1)
  })

  it('clears the address filter', async () => {
    const fake = fakeApi()
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    store.setAddress('a@inbox.test')
    expect(store.address.value).toBe('a@inbox.test')

    store.setAddress(null)
    expect(store.address.value).toBeNull()
    await store.refresh()
    expect(fake.list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20 })
  })

  it('re-reads the chips as part of a page refresh', async () => {
    // The drift the review round found on 2026-11-17: chips were refreshed on a *different*
    // signal (the archive's row count) than the page. A re-sync that rewrites a mail's
    // recipients leaves the row count identical, so the chips could sit one behind
    // `address.list` indefinitely. Tying them to the page read makes "the list is current" and
    // "the chips are current" the same statement.
    const fake = fakeApi({
      list: vi.fn(async () => page([row()])),
      addresses: vi.fn(async () => ({
        ok: true as const,
        data: [{ address: 'a@inbox.test', count: 1, lastReceivedAt: '2026-11-16T12:00:00.000Z' }],
      })),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()

    expect(fake.addresses).toHaveBeenCalledTimes(1)
    expect(store.addresses.value).toHaveLength(1)
  })

  it('keeps the page when the chip read fails, and the chips when the page read fails', async () => {
    // The two reads are independent: neither blanking the other is what stops a transient
    // failure from looking like data loss.
    const fake = fakeApi({
      list: vi.fn(async () => failure('DATABASE_ERROR')),
      addresses: vi.fn(async () => ({
        ok: true as const,
        data: [{ address: 'a@inbox.test', count: 1, lastReceivedAt: null }],
      })),
    })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()

    expect(store.error.value?.code).toBe('DATABASE_ERROR')
    // The chips still landed, because that read succeeded.
    expect(store.addresses.value).toHaveLength(1)
    expect(store.rows.value).toEqual([])
  })
})

describe('reset', () => {
  it('returns every field to its initial value', async () => {
    const fake = fakeApi({ list: vi.fn(async () => page([row()])) })
    const { useMail, resetMailStore } = await loadStore(fake.api)
    const store = useMail()
    await store.refresh()
    store.setQuery('发票')

    resetMailStore()

    expect(store.rows.value).toEqual([])
    expect(store.loaded.value).toBe(false)
    expect(store.query.value).toBe('')
    expect(store.folder.value).toBe('inbox')
    expect(store.pageIndex.value).toBe(1)
    expect(store.pageSize.value).toBe(20)
  })
})

describe('cursor-stack pagination', () => {
  it('navigates forward, backward, and back to first page using the cursor stack', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p1' })], nextCursor: 'c2', total: 45, unreadTotal: 10 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p2' })], nextCursor: 'c3', total: 45, unreadTotal: 10 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p3' })], nextCursor: null, total: 45, unreadTotal: 10 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p2-again' })], nextCursor: 'c3', total: 45, unreadTotal: 10 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p1-again' })], nextCursor: 'c2', total: 45, unreadTotal: 10 },
      })
    const fake = fakeApi({ list })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    expect(store.pageSize.value).toBe(20)
    expect(store.pageIndex.value).toBe(1)
    expect(store.pageCount.value).toBe(3)
    expect(store.hasPrevPage.value).toBe(false)
    expect(store.hasNextPage.value).toBe(true)

    await store.nextPage()
    expect(list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20, cursor: 'c2' })
    expect(store.pageIndex.value).toBe(2)
    expect(store.rows.value.map((r) => r.id)).toEqual(['p2'])
    expect(store.hasPrevPage.value).toBe(true)

    await store.nextPage()
    expect(list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20, cursor: 'c3' })
    expect(store.pageIndex.value).toBe(3)
    expect(store.hasNextPage.value).toBe(false)

    await store.prevPage()
    expect(list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20, cursor: 'c2' })
    expect(store.pageIndex.value).toBe(2)
    expect(store.rows.value.map((r) => r.id)).toEqual(['p2-again'])

    await store.firstPage()
    expect(list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 20 })
    expect(store.pageIndex.value).toBe(1)
    expect(store.rows.value.map((r) => r.id)).toEqual(['p1-again'])
  })

  it('persists pageSize, resets to page 1 on change, and clears stack on filter changes', async () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v)
      },
      removeItem: (k: string) => {
        storage.delete(k)
      },
      clear: () => {
        storage.clear()
      },
    })

    const list = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p1' })], nextCursor: 'c2', total: 60, unreadTotal: 0 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p2' })], nextCursor: 'c3', total: 60, unreadTotal: 0 },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        data: { rows: [row({ id: 'p1-50' })], nextCursor: 'c50-2', total: 60, unreadTotal: 0 },
      })
    const fake = fakeApi({ list })
    const { useMail } = await loadStore(fake.api)
    const store = useMail()

    await store.refresh()
    await store.nextPage()
    expect(store.pageIndex.value).toBe(2)

    await store.setPageSize(50)
    expect(store.pageSize.value).toBe(50)
    expect(store.pageIndex.value).toBe(1)
    expect(store.pageCount.value).toBe(2)
    expect(storage.get('mailPageSize')).toBe('50')
    expect(list).toHaveBeenLastCalledWith({ folder: 'inbox', limit: 50 })

    store.setQuery('hello')
    expect(store.pageIndex.value).toBe(1)
    expect(store.hasPrevPage.value).toBe(false)
  })
})
