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
}
const empty = (cursor: number): ChangePage => ({ changes: [], cursor, has_more: false })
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
    replayStep(4, { changes: [added], cursor: 5, has_more: true }),
    replayStep(5, {
      changes: [added, { seq: 6, id: 70, kind: 'article', op: 'delete' }],
      cursor: 6,
      has_more: false,
    }),
    replayStep(6, {
      changes: [
        { seq: 7, id: 3, kind: 'feed', op: 'delete' },
        { seq: 8, id: 1, kind: 'folder', op: 'delete' },
      ],
      cursor: 8,
      has_more: false,
    }),
  )
  const { syncNative } = await import('./store')
  const { dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  await Promise.all([syncNative(), syncNative()])
  expect(server.calls).toHaveBeenCalledTimes(1)
  expect(await dbGetReaderSnapshot()).toMatchObject({
    items: [{ id: 70, body: '', unread: true, pubDate: 1070000 }],
    feeds: [{ title: 'Native feed' }],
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
      cursor: 6,
      has_more: false,
      changes: [
        { seq: 5, id: 70, kind: 'article', op: 'delete' },
        { seq: 6, id: NaN, kind: 'article', op: 'delete' },
      ],
    }),
  ).rejects.toMatchObject({ name: 'DataError' })
  expect(await dbGetReaderSnapshot()).toEqual(baseline)
  expect(await dbCheckpoint()).toEqual(checkpoint)
  const page: ChangePage = {
    changes: [{ seq: 5, id: 70, kind: 'article', op: 'delete' }],
    cursor: 5,
    has_more: false,
  }
  expect(await dbApplyChanges(checkpoint, page)).toBe(true)
  expect(await dbApplyChanges(checkpoint, page)).toBe(false)
  expect(await dbCheckpoint()).toMatchObject({ cursor: 5 })
})

it('pages older unread and starred history independently, stores detail safely, and preserves confirmed PATCH state', async () => {
  const updated = article(70, { read: true, starred: true })
  const server = stubServer(
    snapshotStep,
    {
      path: '/articles?starred=true&limit=50',
      data: { articles: [article(20, { starred: true })], next_before: 20 },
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
      changes: [{ seq: 5, id: 70, kind: 'article', op: 'upsert', record: updated }],
      cursor: 5,
      has_more: false,
    }),
    replayStep(5),
    { path: '/articles/70', method: 'PATCH', body: { read: false }, status: 500 },
  )
  const { syncNative, loadHistory, loadArticle, mutateNative } = await import('./store')
  const { dbGetReaderSnapshot, dbCheckpoint } = await import('./db')
  const { historyScope, updateArticle } = await import('./api/native')
  await syncNative()
  const { epoch } = (await dbCheckpoint())!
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
  expect(result.history).toEqual(
    new Map([
      ['read=false', null],
      ['starred=true', null],
    ]),
  )
  expect(result.items.at(-1)).toMatchObject({
    contentLoaded: true,
    unread: false,
    starred: true,
    body: '<p>Text <a href="https://fixture.invalid/next" target="_blank" rel="noreferrer noopener">safe</a> <a>bad</a></p>Caption',
  })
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
          changes: [
            { seq, id: 70, kind: 'article', op: 'upsert', record: article(70, { read: true }) },
          ],
          cursor: seq,
          has_more: false,
        }),
      ).toBe(true)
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
      changes: [{ seq: 5, id: 1, kind: 'article', op: 'delete' }],
      cursor: 5,
      has_more: false,
    }),
  ).toBe(true)
  expect(await disk.get('details', 1)).toBeUndefined()
  expect(
    await dbApplyChanges((await dbCheckpoint())!, {
      changes: [{ seq: 6, id: feed.id, kind: 'feed', op: 'delete' }],
      cursor: 6,
      has_more: false,
    }),
  ).toBe(true)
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
