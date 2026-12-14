// @vitest-environment jsdom
import { IDBFactory } from 'fake-indexeddb'
import 'fake-indexeddb/auto'
import { openDB } from 'idb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ArticleRecord, Bootstrap, ChangePage, FeedRecord } from './api/native'

const folder = { id: 1, name: 'Native folder' }
const feed: FeedRecord = {
  id: 3,
  title: '',
  source_title: 'Native feed',
  folder_id: folder.id,
  url: 'https://fixture.invalid/rss',
  last_checked: null,
  last_success: null,
  poll_error: '',
}
const article = (id: number, flags: Partial<ArticleRecord> = {}): ArticleRecord => ({
  id,
  feed_id: feed.id,
  published: 1000 + id,
  title: `Entry ${id}`,
  url: 'https://fixture.invalid/path/article',
  read: false,
  starred: false,
  ...flags,
})
const bootstrap: Bootstrap = {
  cursor: 4,
  feeds: [feed],
  folders: [folder],
  articles: [article(70)],
  unread_counts: { [feed.id]: 12 },
}
const empty = (cursor: number): ChangePage => ({
  changes: [],
  cursor,
  has_more: false,
  unread_counts: bootstrap.unread_counts,
})
const api = '/api/v1'

function stubServer(
  ...steps: {
    path: string
    data?: unknown
    status?: number
    method?: string
    body?: object
    beforeResponse?: () => Promise<void>
  }[]
) {
  const calls = vi.fn<typeof fetch>(async (input, init) => {
    const step = steps.shift()
    expect(step, `Unexpected request to ${input}`).toBeDefined()
    expect(input).toBe(`${api}${step!.path}`)
    expect(init?.method).toBe(step!.method ?? 'GET')
    expect(init?.credentials).toBe('same-origin')
    if (step!.body) expect(JSON.parse(init!.body as string)).toEqual(step!.body)
    await step!.beforeResponse?.()
    return step!.status === 204
      ? new Response(null, { status: 204 })
      : Response.json(step!.data ?? {}, { status: step!.status })
  })
  vi.stubGlobal('fetch', calls)
  return { calls, done: () => expect(steps).toEqual([]) }
}
const snapshotStep = { path: '/bootstrap?recent=10', data: bootstrap }
const replayStep = (after: number, data = empty(after)) => ({
  path: `/changes?after=${after}&limit=200`,
  data,
})

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('indexedDB', new IDBFactory())
})
afterEach(() => vi.unstubAllGlobals())

it('bootstraps a bounded snapshot, replays duplicate pages and deletes all cached rows for a tombstoned feed', async () => {
  const added = { seq: 5, id: 69, kind: 'article', op: 'upsert', record: article(69) } as const
  const server = stubServer(
    snapshotStep,
    replayStep(4, { changes: [added], cursor: 5, has_more: true, unread_counts: null }),
    replayStep(5, {
      ...empty(6),
      changes: [added, { seq: 6, id: 70, kind: 'article', op: 'delete' }],
    }),
    replayStep(6, {
      ...empty(8),
      unread_counts: {},
      changes: [
        { seq: 7, id: 3, kind: 'feed', op: 'delete' },
        { seq: 8, id: 1, kind: 'folder', op: 'delete' },
      ],
    }),
  )
  const { syncNative } = await import('./store')
  const { dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  await Promise.all([syncNative(), syncNative()])
  expect(server.calls).toHaveBeenCalledTimes(1)
  expect(await dbGetReaderSnapshot()).toMatchObject({
    items: [{ id: 70, body: '', unread: true, pubDate: 1070000 }],
    feeds: [{ title: 'Native feed', unreadCount: 12 }],
    folders: [folder],
  })
  await syncNative()
  expect((await dbGetReaderSnapshot()).items.map((row) => row.id)).toEqual([69])
  expect(await dbCheckpoint()).toMatchObject({ cursor: 6 })
  await syncNative()
  expect(await dbGetReaderSnapshot()).toMatchObject({ feeds: [], folders: [], items: [] })
  expect(await dbCheckpoint()).toMatchObject({ cursor: 8 })
  server.done()
})

it('recovers Bookmarks dropped by a pre-upgrade cache without replacing flags or refetching twice', async () => {
  const { dbBootstrap, dbApplyDetail, dbCheckpoint, dbGetReaderSnapshot, NATIVE_DB_NAME } =
    await import('./db')
  const { loadArticle } = await import('./store')
  await dbBootstrap(undefined, bootstrap)
  const checkpoint = (await dbCheckpoint())!
  await dbApplyDetail(checkpoint, article(70), 'Cached text')
  const disk = await openDB(NATIVE_DB_NAME, 2)
  const legacy = await disk.get('items', 70)
  delete legacy.bookmarks
  await disk.put('items', legacy)
  disk.close()
  const server = stubServer({
    path: '/articles/70',
    data: {
      ...article(70, { bookmark: 0, reader_bookmark: 88, read: true, starred: true }),
      content: 'Cached text',
    },
  })
  await loadArticle(checkpoint.epoch, 70)
  await loadArticle(checkpoint.epoch, 70)
  expect((await dbGetReaderSnapshot()).items[0]).toMatchObject({
    bookmarks: { feed: 0, reader: 88 },
    unread: true,
    starred: false,
    body: 'Cached text',
  })
  expect(await dbCheckpoint()).toEqual(checkpoint)
  expect(server.calls).toHaveBeenCalledTimes(1)
})

it('rolls back both snapshot and replay when an IndexedDB row fails mid-transaction', async () => {
  const { dbApplyChanges, dbBootstrap, dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
  await dbBootstrap(undefined, bootstrap)
  const checkpoint = (await dbCheckpoint())!
  const baseline = await dbGetReaderSnapshot()
  await expect(
    dbBootstrap(checkpoint, { ...bootstrap, folders: [{ name: 'Missing key' } as typeof folder] }),
  ).rejects.toMatchObject({ name: 'DataError' })
  await expect(
    dbApplyChanges(checkpoint, {
      ...empty(6),
      changes: [
        { seq: 5, id: 70, kind: 'article', op: 'delete' },
        { seq: 6, id: NaN, kind: 'article', op: 'delete' },
      ],
    }),
  ).rejects.toMatchObject({ name: 'DataError' })
  expect(await dbGetReaderSnapshot()).toEqual(baseline)
  expect(await dbCheckpoint()).toEqual(checkpoint)
  const page: ChangePage = {
    ...empty(5),
    changes: [{ seq: 5, id: 70, kind: 'article', op: 'delete' }],
  }
  expect(await dbApplyChanges(checkpoint, page)).toEqual({ changed: true })
  expect(await dbApplyChanges(checkpoint, page)).toBeNull()
  expect(await dbCheckpoint()).toMatchObject({ cursor: 5 })
})

it('pages history metadata, stores detail safely, and preserves previews and confirmed PATCH state', async () => {
  const preview = { excerpt: 'Summary & context', author: 'Ada News' }
  const olderPreview = { excerpt: 'Older summary', author: 'Lee News' }
  const updated = article(70, { ...preview, has_thumbnail: true, read: true, starred: true })
  const server = stubServer(
    {
      ...snapshotStep,
      data: { ...bootstrap, articles: [article(70, { ...preview, has_thumbnail: true })] },
    },
    {
      path: '/articles?starred=true&limit=50',
      data: {
        articles: [article(20, { ...olderPreview, has_thumbnail: true, starred: true })],
        next_before: 20,
      },
    },
    { path: '/articles?read=false&limit=50', data: { articles: [article(3)], next_before: null } },
    {
      path: '/articles?starred=true&limit=50&before=20',
      data: { articles: [article(2, { starred: true, read: true })], next_before: null },
    },
    {
      path: '/articles/70',
      data: {
        ...article(70),
        content:
          '<p>Text <a href="../next">safe</a> <a href="javascript:bad">bad</a></p><img src="/asset" alt="Caption"><script>bad()</script>',
      },
    },
    replayStep(4),
    { path: '/articles/70', method: 'PATCH', body: { read: true, starred: true }, data: updated },
    replayStep(4, {
      ...empty(5),
      unread_counts: { [feed.id]: 11 },
      changes: [{ seq: 5, id: 70, kind: 'article', op: 'upsert', record: updated }],
    }),
    replayStep(5, { ...empty(5), unread_counts: { [feed.id]: 11 } }),
    { path: '/articles/70', method: 'PATCH', body: { read: false }, status: 500 },
  )
  const { syncNative, loadHistory, loadArticle, mutateNative } = await import('./store')
  const { dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  const { historyScope, updateArticle } = await import('./api/native')
  await syncNative()
  const { epoch } = (await dbCheckpoint())!
  expect((await dbGetReaderSnapshot()).items[0]).toMatchObject({
    ...preview,
    hasThumbnail: true,
    body: '',
  })
  const stars = historyScope({ kind: 'starred' }, 'all')
  await loadHistory(epoch, stars)
  await loadHistory(epoch, historyScope({ kind: 'allUnread' }, 'all'))
  await loadHistory(epoch, stars)
  await loadHistory(epoch, stars) // drained
  await Promise.all([loadArticle(epoch, 70), loadArticle(epoch, 70)])
  const refreshError = vi.fn()
  await mutateNative(epoch, () => updateArticle(70, { read: true, starred: true }), refreshError)
  await expect(
    mutateNative(epoch, () => updateArticle(70, { read: false }), refreshError),
  ).rejects.toMatchObject({ status: 500 })
  expect(refreshError).not.toHaveBeenCalled()
  const result = await dbGetReaderSnapshot()
  expect(result.items.map((row) => row.id)).toEqual([2, 3, 20, 70])
  expect(result.feeds[0].unreadCount).toBe(11) // history and detail do not own the total
  expect(result.history).toEqual(
    new Map([
      ['read=false', null],
      ['starred=true', null],
    ]),
  )
  expect(result.items.find((row) => row.id === 20)).toMatchObject({
    ...olderPreview,
    hasThumbnail: true,
    body: '',
  })
  expect(result.items.find((row) => row.id === 3)?.hasThumbnail).toBeUndefined()
  expect(result.items.find((row) => row.id === 3)?.excerpt).toBeUndefined()
  expect(result.items.at(-1)).toMatchObject({
    ...preview,
    hasThumbnail: true,
    contentLoaded: true,
    unread: false,
    starred: true,
    body: '<p>Text <a href="https://fixture.invalid/next" target="_blank" rel="noreferrer noopener">safe</a> <a>bad</a></p>Caption',
  })
  server.done()
})

it('replays a committed bulk write only over cached older items and recovers if refresh fails', async () => {
  const { syncNative, mutateNative, loadArticle } = await import('./store')
  const { dbApplyHistory, dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  const { markFeedRead } = await import('./api/native')
  const starred = article(70, { starred: true })
  const path = `/feeds/${feed.id}/read`
  const server = stubServer(
    { ...snapshotStep, data: { ...bootstrap, articles: [starred] } },
    { path: '/articles/70', data: { ...starred, content: '<p>A cached body</p>' } },
    replayStep(4),
    { path, method: 'POST', body: { read: true }, status: 204 },
    {
      ...replayStep(4, {
        changes: [
          {
            seq: 5,
            id: feed.id,
            kind: 'feed_read',
            op: 'upsert',
            record: { id: feed.id, max_article_id: 70 },
          },
        ],
        cursor: 5,
        has_more: true,
        unread_counts: null,
      }),
      beforeResponse: async () => {
        // History in another tab may already include a post-bulk arrival.
        expect(
          await dbApplyHistory((await dbCheckpoint())!, '', undefined, {
            articles: [article(71), article(20, { read: true })],
            next_before: 20,
          }),
        ).toBe(true)
      },
    },
    { path: '/changes?after=5&limit=200', status: 503 },
    replayStep(5, {
      ...empty(7),
      changes: [
        { seq: 6, id: 71, kind: 'article', op: 'upsert', record: article(71) },
        { seq: 7, id: 70, kind: 'article', op: 'upsert', record: starred }, // mark unread again
      ],
      unread_counts: { [feed.id]: 2 },
    }),
  )
  await syncNative()
  const { epoch } = (await dbCheckpoint())!
  await loadArticle(epoch, 70)
  const refreshError = vi.fn()
  await mutateNative(epoch, () => markFeedRead(feed.id), refreshError)
  expect(refreshError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 503 }))
  expect(await dbCheckpoint()).toMatchObject({ cursor: 5 })
  const intermediate = await dbGetReaderSnapshot()
  expect(intermediate.feeds).toMatchObject([{ id: feed.id, unreadCount: 12 }])
  expect(intermediate.history.get('')).toBe(20)
  expect(intermediate.items).toMatchObject([
    { id: 20, unread: false },
    { id: 70, unread: false, starred: true, body: '<p>A cached body</p>' },
    { id: 71, unread: true },
  ])
  await syncNative()
  expect(await dbCheckpoint()).toMatchObject({ cursor: 7 })
  expect(await dbGetReaderSnapshot()).toMatchObject({
    feeds: [{ id: feed.id, unreadCount: 2 }],
    items: [
      { id: 20, unread: false },
      { id: 70, unread: true, starred: true, body: '<p>A cached body</p>' },
      { id: 71, unread: true },
    ],
  })
  server.done()
})

it('publishes committed count-only repair during preflight even when the write fails, but not unchanged polling', async () => {
  const repaired = replayStep(4, { ...empty(4), unread_counts: { [feed.id]: 2 } })
  const server = stubServer(snapshotStep, repaired, repaired)
  const { syncNative, mutateNative, onStoreChange } = await import('./store')
  const { dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
  await syncNative()
  const checkpoint = (await dbCheckpoint())!
  const listener = vi.fn(() => dbGetReaderSnapshot())
  const unsubscribe = onStoreChange(listener)
  const error = new Error('Write failed')
  const write = vi.fn(async () => {
    expect(listener).toHaveBeenCalledTimes(1)
    expect(await listener.mock.results[0].value).toMatchObject({ feeds: [{ unreadCount: 2 }] })
    throw error
  })
  await expect(mutateNative(checkpoint.epoch, write, vi.fn())).rejects.toBe(error)
  expect(await dbCheckpoint()).toEqual(checkpoint)
  await syncNative()
  expect(listener).toHaveBeenCalledTimes(1)
  unsubscribe()
  server.done()
})

it.each(['advanced', 'replaced'] as const)(
  'does not publish or apply a stale count-only page after a checkpoint was %s',
  async (race) => {
    const { syncNative, onStoreChange } = await import('./store')
    const { dbApplyChanges, dbBootstrap, dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
    const totals = { [feed.id]: 9 }
    const fresh = { ...empty(5), unread_counts: totals }
    const server = stubServer(
      snapshotStep,
      {
        ...replayStep(4, { ...empty(4), unread_counts: {} }),
        beforeResponse: async () => {
          const checkpoint = (await dbCheckpoint())!
          if (race === 'advanced') {
            expect(
              await dbApplyChanges(checkpoint, {
                ...fresh,
                changes: [
                  {
                    seq: 5,
                    id: 70,
                    kind: 'article',
                    op: 'upsert',
                    record: article(70, { read: true }),
                  },
                ],
              }),
            ).toEqual({ changed: true })
          } else {
            expect(await dbBootstrap(checkpoint, { ...bootstrap, unread_counts: totals })).toBe(
              true,
            )
          }
        },
      },
      race === 'advanced' ? replayStep(5, fresh) : replayStep(4, { ...fresh, cursor: 4 }),
    )
    await syncNative()
    const listener = vi.fn()
    const unsubscribe = onStoreChange(listener)
    await syncNative()
    expect(listener).not.toHaveBeenCalled()
    expect(await dbGetReaderSnapshot()).toMatchObject({ feeds: [{ unreadCount: 9 }] })
    unsubscribe()
    server.done()
  },
)

it('rejects older API responses without changing the native cache', async () => {
  const server = stubServer(
    { ...snapshotStep, data: { ...bootstrap, unread_counts: undefined } },
    snapshotStep,
    { ...replayStep(4), data: { cursor: 4, changes: [], has_more: false } },
  )
  const { syncNative } = await import('./store')
  const { dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
  await expect(syncNative()).rejects.toThrow('Update the native API and web preview together.')
  expect(await dbCheckpoint()).toBeUndefined()
  await syncNative()
  const checkpoint = await dbCheckpoint()
  await expect(syncNative()).rejects.toThrow('Update the native API and web preview together.')
  expect(await dbCheckpoint()).toEqual(checkpoint)
  expect(await dbGetReaderSnapshot()).toMatchObject({ feeds: [{ unreadCount: 12 }] })
  server.done()
})

it('409 replaces only the native mirror and fences queued mutations from reused native IDs', async () => {
  const legacy = await openDB('dripfeed', 2, {
    upgrade(db) {
      db.createObjectStore('items')
    },
  })
  await legacy.put('items', { id: 70, title: 'Old item' }, 70)
  localStorage.setItem('dripfeed.settings', 'legacy-sentinel')
  const server = stubServer(
    snapshotStep,
    { path: '/articles?limit=50', data: { articles: [article(2)], next_before: 2 } },
    { path: '/changes?after=4&limit=200', status: 409 },
    {
      ...snapshotStep,
      data: {
        ...bootstrap,
        cursor: 1,
        articles: [article(70, { title: 'Replacement with reused ID' })],
      },
    },
  )
  const { syncNative, loadHistory, mutateNative } = await import('./store')
  const { dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  const { historyScope } = await import('./api/native')
  await syncNative()
  const { epoch } = (await dbCheckpoint())!
  await loadHistory(epoch, historyScope({ kind: 'all' }, 'all'))
  const write = vi.fn()
  await expect(mutateNative(epoch, write, vi.fn())).rejects.toThrow('native cache was rebuilt')
  expect(write).not.toHaveBeenCalled()
  expect(await dbCheckpoint()).toMatchObject({ cursor: 1 })
  expect(await dbGetReaderSnapshot()).toMatchObject({
    items: [{ title: 'Replacement with reused ID' }],
    history: new Map(),
  })
  expect((await dbCheckpoint())!.epoch).not.toBe(epoch)
  expect(await legacy.get('items', 70)).toEqual({ id: 70, title: 'Old item' })
  expect(localStorage.getItem('dripfeed.settings')).toBe('legacy-sentinel')
  localStorage.removeItem('dripfeed.settings')
  legacy.close()
  server.done()
})

it('commits a restore fence only once and never fences a replacement epoch with a late 409', async () => {
  const { dbBootstrap, dbCheckpoint, dbRequireRestore } = await import('./db')
  await dbBootstrap(undefined, bootstrap)
  const old = (await dbCheckpoint())!
  expect(await dbRequireRestore(old)).toBe(true)
  const fenced = (await dbCheckpoint())!
  expect(fenced).toEqual({ ...old, restoreRequired: true })
  expect(await dbRequireRestore(old)).toBe(false)
  expect(await dbBootstrap(fenced, bootstrap)).toBe(true)
  const replacement = (await dbCheckpoint())!
  expect(replacement.epoch).not.toBe(old.epoch)
  expect(await dbRequireRestore(old)).toBe(false)
  expect(await dbCheckpoint()).toEqual(replacement)
})

it('does not turn a first-page request into tail paging when another tab already hydrated it', async () => {
  const { dbApplyHistory, dbBootstrap, dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
  const { historyScope } = await import('./api/native')
  const { loadHistory, onStoreChange } = await import('./store')
  const scope = historyScope({ kind: 'feed', id: 3 }, 'unread')
  await dbBootstrap(undefined, bootstrap)
  const checkpoint = (await dbCheckpoint())!
  await dbApplyHistory(checkpoint, scope.key, undefined, {
    articles: [article(64)],
    next_before: 64,
  })
  const server = stubServer()
  const refresh = vi.fn()
  const unsubscribe = onStoreChange(refresh)
  await loadHistory(checkpoint.epoch, scope, () => true, { before: undefined })
  expect(server.calls).not.toHaveBeenCalled()
  expect(refresh).toHaveBeenCalledTimes(1)
  expect((await dbGetReaderSnapshot()).history.get(scope.key)).toBe(64)
  unsubscribe()
})

it.each(['replay', 'replay twice', 'paged', 'rebuilt'] as const)(
  'reconciles an in-flight history page after another tab %s',
  async (race) => {
    const { dbApplyChanges, dbApplyHistory, dbBootstrap, dbCheckpoint, dbGetReaderSnapshot } =
      await import('./db')
    const { loadHistory, onStoreChange } = await import('./store')
    const { historyScope } = await import('./api/native')
    const scope = historyScope({ kind: 'all' }, 'all')
    await dbBootstrap(undefined, bootstrap)
    const checkpoint = (await dbCheckpoint())!
    await dbApplyHistory(checkpoint, scope.key, undefined, { articles: [], next_before: 60 })
    const replayFrom = async (from: typeof checkpoint) => {
      const seq = from.cursor + 1
      expect(
        await dbApplyChanges(from, {
          ...empty(seq),
          changes: [
            { seq, id: 70, kind: 'article', op: 'upsert', record: article(70, { read: true }) },
          ],
        }),
      ).toEqual({ changed: true })
    }
    const path = '/articles?limit=50&before=60'
    const retry = race === 'replay' || race === 'replay twice'
    const server = stubServer(
      {
        path,
        data: { articles: [article(50)], next_before: 50 },
        beforeResponse: async () => {
          if (race === 'paged') {
            expect(
              await dbApplyHistory(checkpoint, scope.key, 60, {
                articles: [article(40)],
                next_before: 40,
              }),
            ).toBe(true)
          } else if (race === 'rebuilt') {
            expect(await dbBootstrap(checkpoint, bootstrap)).toBe(true)
            // Even an identical bookmark must not permit stale work into a new epoch.
            expect(
              await dbApplyHistory((await dbCheckpoint())!, scope.key, undefined, {
                articles: [],
                next_before: 60,
              }),
            ).toBe(true)
          } else {
            await replayFrom(checkpoint)
          }
        },
      },
      ...(retry
        ? [
            {
              path,
              data: { articles: [article(51)], next_before: 51 },
              beforeResponse: async () => {
                if (race === 'replay twice') await replayFrom((await dbCheckpoint())!)
              },
            },
          ]
        : []),
    )
    const refresh = vi.fn()
    const unsubscribe = onStoreChange(refresh)
    await loadHistory(checkpoint.epoch, scope)
    const snapshot = await dbGetReaderSnapshot()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(server.calls).toHaveBeenCalledTimes(retry ? 2 : 1)
    expect(snapshot.history.get(scope.key)).toBe(
      race === 'replay' ? 51 : race === 'paged' ? 40 : 60,
    )
    expect(snapshot.items.map((row) => row.id)).toEqual(
      race === 'replay' ? [51, 70] : race === 'paged' ? [40, 70] : [70],
    )
    unsubscribe()
    server.done()
  },
)

it('keeps only a bounded set of opened bodies off the metadata store and clears detail on deletion', async () => {
  const {
    DETAIL_CACHE_LIMIT,
    NATIVE_DB_NAME,
    dbApplyChanges,
    dbApplyDetail,
    dbBootstrap,
    dbCheckpoint,
    dbGetReaderSnapshot,
  } = await import('./db')
  await dbBootstrap(undefined, bootstrap)
  const checkpoint = (await dbCheckpoint())!
  vi.spyOn(Date, 'now').mockReturnValue(1) // same-clock inserts must still keep the newly opened body
  try {
    for (let id = DETAIL_CACHE_LIMIT + 2; id > 0; id--) {
      expect(await dbApplyDetail(checkpoint, article(id), `Body ${id}`)).toBe(true)
    }
  } finally {
    vi.restoreAllMocks()
  }
  const snapshot = await dbGetReaderSnapshot()
  expect(snapshot.items).toHaveLength(DETAIL_CACHE_LIMIT + 3)
  expect(snapshot.items.filter((row) => row.contentLoaded)).toHaveLength(DETAIL_CACHE_LIMIT)
  expect(snapshot.items[0]).toMatchObject({ id: 1, body: 'Body 1', contentLoaded: true })
  const disk = await openDB(NATIVE_DB_NAME, 2)
  expect(await disk.count('details')).toBe(DETAIL_CACHE_LIMIT)
  expect((await disk.getAll('items')).every((row) => !row.body && !row.contentLoaded)).toBe(true)
  expect(
    await dbApplyChanges(checkpoint, {
      ...empty(5),
      changes: [{ seq: 5, id: 1, kind: 'article', op: 'delete' }],
    }),
  ).toEqual({ changed: true })
  expect(await disk.get('details', 1)).toBeUndefined()
  expect(
    await dbApplyChanges((await dbCheckpoint())!, {
      ...empty(6),
      unread_counts: {},
      changes: [{ seq: 6, id: feed.id, kind: 'feed', op: 'delete' }],
    }),
  ).toEqual({ changed: true })
  expect(await disk.count('details')).toBe(0)
  disk.close()
})

it('upgrades native preview metadata and bookmarks without retaining old unbounded bodies or links', async () => {
  const { NATIVE_DB_NAME, dbGetReaderSnapshot } = await import('./db')
  const v1 = await openDB(NATIVE_DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore('items', { keyPath: 'id' }).createIndex('by-feed', 'feedId')
      db.createObjectStore('feeds', { keyPath: 'id' })
      db.createObjectStore('folders', { keyPath: 'id' })
      db.createObjectStore('sync')
      db.createObjectStore('history')
    },
  })
  await v1.put('items', {
    ...article(70),
    feedId: feed.id,
    url: `https://fixture.invalid/${'x'.repeat(3000)}`,
    body: 'Old body',
    contentLoaded: true,
  })
  await v1.put('sync', { epoch: 'prior', cursor: 20 }, 'checkpoint')
  await v1.put('history', 60, '')
  v1.close()
  const snapshot = await dbGetReaderSnapshot()
  expect(snapshot).toMatchObject({
    epoch: 'prior',
    history: new Map([['', 60]]),
    items: [{ id: 70, url: '', body: '' }],
  })
  expect(snapshot.items[0].contentLoaded).toBeUndefined()
})

it('loads sanitized fulltext outside the mirror queue and preserves the cached feed excerpt and flags', async () => {
  const { loadFulltext, loadArticle, mutateNative, syncNative } = await import('./store')
  const { dbCheckpoint, dbGetReaderSnapshot } = await import('./db')
  const { updateArticle } = await import('./api/native')
  let release!: () => void
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => (notifyStarted = resolve))
  const pending = new Promise<void>((resolve) => (release = resolve))
  const updated = article(70, { read: true, starred: true })
  const server = stubServer(
    snapshotStep,
    { path: '/articles/70', data: { ...article(70), content: '<p>Feed version</p>' } },
    {
      path: '/articles/70/fulltext',
      method: 'POST',
      body: {},
      data: {
        html: '<base href="https://ignored.invalid/"><p>Full prose with <a href="related">related reading</a></p><img src="https://image.invalid/" alt="Caption"><script>script text</script>',
        base_url: 'https://fixture.invalid/final/story',
      },
      beforeResponse: async () => {
        notifyStarted()
        await pending
      },
    },
    replayStep(4),
    { path: '/articles/70', method: 'PATCH', body: { read: true, starred: true }, data: updated },
    replayStep(4, {
      cursor: 5,
      has_more: false,
      changes: [{ seq: 5, kind: 'article', op: 'upsert', id: 70, record: updated }],
      unread_counts: {},
    }),
  )
  await syncNative()
  const { epoch } = (await dbCheckpoint())!
  await loadArticle(epoch, 70)
  expect(await loadFulltext(epoch, 70, true)).toBeNull() // absent historical default
  const result = loadFulltext(epoch, 70, false)
  await started
  const onRefreshError = vi.fn()
  await mutateNative(epoch, () => updateArticle(70, { read: true, starred: true }), onRefreshError)
  release()
  const body = await result
  expect(onRefreshError).not.toHaveBeenCalled()
  expect(body).toContain('href="https://fixture.invalid/final/related"')
  expect(body).toContain('Caption')
  expect(body).not.toMatch(/<(img|script|base)|script text/)
  expect(await dbGetReaderSnapshot()).toMatchObject({
    feeds: [{ fullTextEnabled: false }],
    items: [{ id: 70, starred: true, unread: false, body: '<p>Feed version</p>' }],
  })
  server.done()
})

it.each(['epoch', 'feed deleted', 'disabled'] as const)(
  'ignores a fulltext response after cache change: %s',
  async (reason) => {
    const { loadFulltext } = await import('./store')
    const { dbBootstrap, dbCheckpoint, dbApplyChanges } = await import('./db')
    const enabled = { ...feed, full_text_enabled: true }
    await dbBootstrap(undefined, { ...bootstrap, feeds: [enabled] })
    const checkpoint = (await dbCheckpoint())!
    const server = stubServer({
      path: '/articles/70/fulltext',
      method: 'POST',
      data: { html: '<p>Old publisher result</p>', base_url: article(70).url },
      beforeResponse: async () => {
        if (reason === 'epoch') {
          await dbBootstrap(checkpoint, { ...bootstrap, feeds: [enabled] })
        } else {
          await dbApplyChanges(checkpoint, {
            cursor: 5,
            has_more: false,
            unread_counts: reason === 'feed deleted' ? {} : bootstrap.unread_counts,
            changes: [
              reason === 'feed deleted'
                ? { seq: 5, kind: 'feed', op: 'delete', id: feed.id }
                : {
                    seq: 5,
                    kind: 'feed',
                    op: 'upsert',
                    id: feed.id,
                    record: { ...feed, full_text_enabled: false },
                  },
            ],
          })
        }
      },
    })
    expect(await loadFulltext(checkpoint.epoch, 70, true)).toBeNull()
    server.done()
  },
)

it('only offers a warm-cache epoch when the first changes request cannot reach the API', async () => {
  const aborted = (after: number) => ({
    ...replayStep(after),
    beforeResponse: async () => {
      throw new TypeError('Failed to fetch')
    },
  })
  const server = stubServer(
    { ...aborted(0), path: snapshotStep.path },
    snapshotStep,
    aborted(4),
    replayStep(4, {
      changes: [{ seq: 5, id: 70, kind: 'article', op: 'delete' }],
      cursor: 5,
      has_more: true,
      unread_counts: null,
    }),
    aborted(5),
  )
  const { syncNative, WarmCacheError } = await import('./store')
  const { ApiTransportError } = await import('./api/client')
  const { dbCheckpoint } = await import('./db')
  await expect(syncNative()).rejects.toBeInstanceOf(ApiTransportError)
  expect(await dbCheckpoint()).toBeUndefined()
  await syncNative()
  await expect(syncNative()).rejects.toMatchObject({ epoch: (await dbCheckpoint())?.epoch })
  const partial = await syncNative().catch((error: unknown) => error)
  expect(partial).toBeInstanceOf(ApiTransportError)
  expect(partial).not.toBeInstanceOf(WarmCacheError)
  expect(await dbCheckpoint()).toMatchObject({ cursor: 5 })
  server.done()
})
