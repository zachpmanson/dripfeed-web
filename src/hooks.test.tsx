// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { act, StrictMode, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppData } from './hooks'
import type { ArticleRecord, Bootstrap, ChangePage } from './api/native'

const bootstrap = (cursor: number): Bootstrap => ({
  cursor,
  feeds: [],
  folders: [],
  articles: [],
  unread_counts: {},
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

let root: Root
let deliverHint: (owner: string) => void
beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      onmessage?: (event: { data: string }) => void
      constructor() {
        deliverHint = (owner) => this.onmessage?.({ data: owner })
      }
      postMessage() {} // Local notifications must not depend on a broadcast echo.
      close() {
        this.onmessage = undefined
      }
    },
  )
  root = createRoot(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountReader() {
  const { useStore } = await import('./hooks')
  let reader!: AppData
  const readyEpochs: string[] = []
  function Probe() {
    const current = useStore({ kind: 'all' }, 'all', '')
    useLayoutEffect(() => {
      reader = current
      if (current.ready) readyEpochs.push(current.epoch!)
    }, [current])
    return null
  }
  await act(async () =>
    root.render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    ),
  )
  return { reader: () => reader, readyEpochs }
}

it.each(['snapshot', 'checkpoint'] as const)(
  'never admits the first startup snapshot of A when a fence hint arrives during its %s read',
  async (delay) => {
    const db = await import('./db')
    const readSnapshot = db.dbGetReaderSnapshot
    const readCheckpoint = db.dbCheckpoint
    const snapshotCaptured = deferred<string>()
    const releaseSnapshot = deferred<void>()
    const checkpointCaptured = deferred<void>()
    const releaseCheckpoint = deferred<void>()
    const checkpointSpy = vi.spyOn(db, 'dbCheckpoint')
    const fetch = vi.fn(async () => Response.json(bootstrap(1)))
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(db, 'dbGetReaderSnapshot').mockImplementationOnce(async () => {
      const next = await readSnapshot()
      snapshotCaptured.resolve(next.epoch!)
      if (delay === 'snapshot') {
        await releaseSnapshot.promise
      } else {
        // Return a committed, healthy A read to the hook after B has replaced A.
        checkpointSpy.mockImplementationOnce(async () => {
          const checkpoint = await readCheckpoint()
          checkpointCaptured.resolve()
          await releaseCheckpoint.promise
          return checkpoint
        })
      }
      return next
    })
    const { reader, readyEpochs } = await mountReader()
    const a = await snapshotCaptured.promise
    try {
      if (delay === 'checkpoint') await checkpointCaptured.promise
      expect(reader()).toMatchObject({ ready: false, epoch: undefined, offline: false })
      expect(await readCheckpoint()).toMatchObject({ epoch: a, cursor: 1 })
      // Another tab commits the restore fence and replacement before delivering its hint.
      expect(await db.dbRequireRestore((await readCheckpoint())!)).toBe(true)
      expect(await db.dbBootstrap(await readCheckpoint(), bootstrap(2))).toBe(true)
      const b = (await readCheckpoint())!.epoch
      expect(b).not.toBe(a)
      deliverHint(a)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => {
        const startup = reader().actions.syncNow() // Join the in-flight check, not a retry.
        releaseSnapshot.resolve()
        releaseCheckpoint.resolve()
        expect(await startup).toBe(false)
      })
    }
    expect(reader()).toMatchObject({ ready: false, epoch: undefined, offline: false })
    expect(readyEpochs).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(1)
  },
)

it('keeps current B visible and does not recheck the API on an unrelated A hint', async () => {
  const db = await import('./db')
  const readSnapshot = db.dbGetReaderSnapshot
  const synced = deferred<void>()
  const fetch = vi.fn(async () =>
    Response.json({ cursor: 1, changes: [], has_more: false, unread_counts: {} }),
  )
  vi.stubGlobal('fetch', fetch)
  expect(await db.dbBootstrap(undefined, bootstrap(1))).toBe(true)
  const a = (await db.dbCheckpoint())!
  expect(await db.dbRequireRestore(a)).toBe(true)
  expect(await db.dbBootstrap(await db.dbCheckpoint(), bootstrap(1))).toBe(true)
  const b = (await db.dbCheckpoint())!.epoch
  const release = deferred<void>()
  vi.spyOn(db, 'dbGetReaderSnapshot').mockImplementationOnce(async () => {
    const next = await readSnapshot()
    synced.resolve()
    await release.promise
    return next
  })
  const { reader, readyEpochs } = await mountReader()
  await synced.promise
  await act(async () => {
    const startup = reader().actions.syncNow()
    // B is the startup candidate and still durable when the late A hint arrives.
    deliverHint(a.epoch)
    release.resolve()
    expect(await startup).toBe(true)
  })
  expect(reader()).toMatchObject({ ready: true, epoch: b, offline: false })
  await act(async () => deliverHint(a.epoch))
  expect(reader()).toMatchObject({ ready: true, epoch: b, offline: false })
  expect(readyEpochs).not.toContain(a.epoch)
  expect(fetch).toHaveBeenCalledTimes(1)
})

const row: ArticleRecord = {
  id: 9,
  feed_id: 3,
  title: 'Article',
  url: 'https://example.test/article',
  published: null,
  read: false,
  starred: false,
}
const seed: Bootstrap = {
  ...bootstrap(4),
  feeds: [
    {
      id: 3,
      url: 'https://example.test/feed',
      folder_id: null,
      title: 'Feed',
      source_title: 'Feed',
      last_checked: null,
      last_success: null,
      poll_error: '',
    },
  ],
  articles: [row],
  unread_counts: { 3: 12 },
}
const changes = (cursor: number, count = 12): ChangePage => ({
  cursor,
  has_more: false,
  changes: [],
  unread_counts: { 3: count },
})
const changed = (cursor: number, flags: Partial<ArticleRecord>, count: number): ChangePage => ({
  ...changes(cursor, count),
  changes: [
    { seq: cursor, id: row.id, kind: 'article', op: 'upsert', record: { ...row, ...flags } },
  ],
})
const replayPath = (cursor: number) => `/changes?after=${cursor}&limit=200`
const patchPath = '/articles/9'

function holdResponse() {
  const started = deferred<void>()
  const result = deferred<Response>()
  return {
    started: started.promise,
    release: result.resolve,
    respond: () => {
      started.resolve()
      return result.promise
    },
  }
}

function mockFlagsServer(
  ...next: (readonly [path: string, respond: () => Response | Promise<Response>, body?: object])[]
) {
  const replies = new Map<string, typeof next>()
  for (const step of next) {
    const queue = replies.get(step[0]) ?? []
    queue.push(step)
    replies.set(step[0], queue)
  }
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '')
    if (path === '/bootstrap?recent=10') return Response.json(seed)
    const step = replies.get(path)?.shift()
    if (!step && path.startsWith('/changes')) {
      throw new Error(`Unexpected replay request: ${path}`)
    }
    expect(step, `Unexpected request: ${path}`).toBeDefined()
    expect(init.method).toBe(step![2] ? 'PATCH' : 'GET')
    if (step![2]) expect(JSON.parse(String(init.body))).toEqual(step![2])
    return step![1]()
  })
  vi.stubGlobal('fetch', fetch)
  return {
    patches: () => fetch.mock.calls.filter(([, init]) => init.method === 'PATCH'),
    done: () => expect([...replies.values()].flat()).toEqual([]),
  }
}

async function flagsReader() {
  // Control the startup API boundary too instead of relying on act to drain IDB.
  const db = await import('./db')
  const read = db.dbGetReaderSnapshot
  const captured = deferred<void>()
  const release = deferred<void>()
  vi.spyOn(db, 'dbGetReaderSnapshot').mockImplementationOnce(async () => {
    const snapshot = await read()
    captured.resolve()
    await release.promise
    return snapshot
  })
  const { reader } = await mountReader()
  await captured.promise
  await act(async () => {
    const startup = reader().actions.syncNow()
    release.resolve()
    expect(await startup).toBe(true)
  })
  const flags = () => {
    const { unread, starred } = reader().pool[0]
    return [unread, starred, reader().feeds.get(3)?.unreadCount]
  }
  const readAs = (unread: boolean) => reader().actions.setRead(reader().pool[0], unread)
  const star = () => reader().actions.setStar(reader().pool[0], true)
  return { reader, db, flags, readAs, star }
}

it('rolls back only the failed latest field over an earlier commit and a pending independent star', async () => {
  const setRead = holdResponse()
  const setUnread = holdResponse()
  const setStarred = holdResponse()
  const server = mockFlagsServer(
    [replayPath(4), () => Response.json(changes(4))],
    [patchPath, setRead.respond, { read: true }],
    [replayPath(4), () => Response.json(changed(5, { read: true }, 11))],
    [replayPath(5), () => Response.json(changes(5, 11))],
    [patchPath, setUnread.respond, { read: false }],
    [replayPath(5), () => Response.json(changes(5, 11))],
    [patchPath, setStarred.respond, { starred: true }],
    [replayPath(5), () => Response.json(changed(6, { read: true, starred: true }, 11))],
  )
  const { reader, db, flags, readAs, star } = await flagsReader()
  let first!: Promise<void>
  await act(async () => {
    first = readAs(false)
    await setRead.started
  })
  expect(flags()).toEqual([false, false, 12])
  expect(await db.dbGetReaderSnapshot()).toMatchObject({
    items: [{ unread: true, starred: false }],
    feeds: [{ unreadCount: 12 }],
  })

  let second!: Promise<void>
  let third!: Promise<void>
  act(() => {
    second = readAs(true)
    third = star()
  })
  expect(flags()).toEqual([true, true, 12])
  await act(async () => {
    setRead.release(Response.json({ ...row, read: true }))
    await first
    await setUnread.started
  })
  expect(flags()).toEqual([true, true, 11])
  await act(async () => {
    setUnread.release(Response.json({ error: 'Could not mark unread' }, { status: 503 }))
    await second
    await setStarred.started
  })
  expect(flags()).toEqual([false, true, 11])
  expect(reader().error).toBe('Could not mark unread')
  await act(async () => {
    setStarred.release(Response.json({ ...row, read: true, starred: true }))
    await third
  })
  expect(flags()).toEqual([false, true, 11])
  server.done()
})

it('keeps a confirmed read visible through repeated 503s and publishes detail and history at a partial cursor', async () => {
  const { historyScope } = await import('./api/native')
  const { loadHistory } = await import('./store')
  const tail = holdResponse()
  const finish = holdResponse()
  const server = mockFlagsServer(
    [replayPath(4), () => Response.json(changes(4))],
    [patchPath, () => Response.json({ ...row, read: true }), { read: true }],
    [
      replayPath(4),
      () =>
        Response.json({ ...changed(5, { read: true }, 11), has_more: true, unread_counts: null }),
    ],
    [replayPath(5), tail.respond],
    [replayPath(5), () => Response.json({ error: 'Still unavailable' }, { status: 503 })],
    [patchPath, () => Response.json({ ...row, read: true, content: '<p>Loaded body</p>' })],
    [
      '/articles?limit=50',
      () =>
        Response.json({ articles: [{ ...row, id: 10, title: 'History row' }], next_before: null }),
    ],
    [replayPath(5), finish.respond],
    [replayPath(7), () => Response.json(changes(7, 14))],
  )
  const { reader, db, flags, readAs } = await flagsReader()
  let write!: Promise<void>
  await act(async () => {
    write = readAs(false)
    await tail.started
  })
  expect(await db.dbGetReaderSnapshot()).toMatchObject({
    cursor: 5,
    partial: true,
    items: [{ unread: false }],
    feeds: [{ unreadCount: 12 }],
  })
  expect(flags()).toEqual([false, false, 12])
  await act(async () => {
    tail.release(Response.json({}, { status: 503 }))
    await write
  })
  expect(flags()).toEqual([false, false, 12])
  expect(reader().error).toBeTruthy()

  await act(async () => expect(await reader().actions.syncNow()).toBe(false))
  expect(reader()).toMatchObject({ ready: true, offline: false, error: 'Still unavailable' })
  expect(flags()).toEqual([false, false, 12])

  const owner = reader().epoch!
  await act(async () => reader().actions.openArticle(row.id))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(reader().pool[0]).toMatchObject({ body: '<p>Loaded body</p>', contentLoaded: true })
  })
  expect(flags()).toEqual([false, false, 12])
  const scope = historyScope({ kind: 'all' }, 'all')
  await act(async () => loadHistory(owner, scope))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(reader().pool[1]).toMatchObject({ id: 10, title: 'History row' })
  })
  expect(await db.dbHistoryState(scope.key)).toMatchObject({ before: null })
  expect(await db.dbCheckpoint()).toMatchObject({ cursor: 5, partial: true })
  expect(flags()).toEqual([false, false, 12])

  let sync!: Promise<boolean>
  await act(async () => {
    sync = reader().actions.syncNow()
    await finish.started
  })
  // Another tab can start the next replay before our confirmation snapshot
  // is read. Its totals at 6 already account for our PATCH, but the flag at 7
  // has advanced again. Neither is a valid basis for settling against 7.
  const applyChanges = db.dbApplyChanges
  vi.spyOn(db, 'dbApplyChanges').mockImplementationOnce(async (checkpoint, page) => {
    const result = await applyChanges(checkpoint, page)
    expect(
      await applyChanges((await db.dbCheckpoint())!, {
        ...changed(7, { read: false, title: 'Later article' }, 14),
        has_more: true,
        unread_counts: null,
      }),
    ).toEqual({ changed: true })
    return result
  })
  await act(async () => {
    finish.release(Response.json(changed(6, { read: true }, 11)))
    expect(await sync).toBe(false)
  })
  expect(await db.dbGetReaderSnapshot()).toMatchObject({
    cursor: 7,
    partial: true,
    items: [{ unread: true }, { id: 10 }],
    feeds: [{ unreadCount: 11 }],
  })
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(reader().pool[0].title).toBe('Later article')
  })
  expect(flags()).toEqual([false, false, 11])

  // The later authoritative flag and aggregate win once a complete boundary
  // is admitted; a matching optimistic value is not required for settlement.
  await act(async () => expect(await reader().actions.syncNow()).toBe(true))
  expect(flags()).toEqual([true, false, 14])
  server.done()
})

it('does not retain a confirmed overlay on 503 if another tab fenced the mirror during sync', async () => {
  const retry = holdResponse()
  const server = mockFlagsServer(
    [replayPath(4), () => Response.json(changes(4))],
    [patchPath, () => Response.json({ ...row, read: true }), { read: true }],
    [replayPath(4), () => Response.json({}, { status: 503 })],
    [replayPath(4), retry.respond],
  )
  const { reader, db, flags, readAs } = await flagsReader()
  await act(async () => readAs(false))
  expect(flags()).toEqual([false, false, 12])
  await act(async () => {
    const syncing = reader().actions.syncNow()
    await retry.started
    // A missed cross-tab hint must not make the invalid checkpoint usable.
    expect(await db.dbRequireRestore((await db.dbCheckpoint())!)).toBe(true)
    retry.release(Response.json({}, { status: 503 }))
    expect(await syncing).toBe(false)
  })
  expect(reader()).toMatchObject({ ready: false, offline: false })
  expect(flags()).toEqual([true, false, 12])
  server.done()
})

it.each(['offline', 'auth', 'restore'] as const)(
  'quarantines queued intents at the %s boundary',
  async (boundary) => {
    const setRead = holdResponse()
    const attempted = deferred<void>()
    const server = mockFlagsServer(
      [replayPath(4), () => Response.json(changes(4))],
      [patchPath, setRead.respond, { read: true }],
      ...(boundary === 'offline'
        ? [[replayPath(4), () => Response.json(changed(5, { read: true }, 11))] as const]
        : []),
    )
    const { reader, db, flags, readAs, star } = await flagsReader()
    const checkpoint = (await db.dbCheckpoint())!
    let write!: Promise<void>
    let queued!: Promise<void>
    await act(async () => {
      write = readAs(false)
      queued = star()
      await setRead.started
    })
    expect(flags()).toEqual([false, true, 12])
    await act(async () => {
      if (boundary === 'restore') {
        // Simulate a different tab fencing and replacing the mirror while the
        // PATCH is on the wire. Delay the reply until the hint was validated.
        expect(await db.dbRequireRestore(checkpoint)).toBe(true)
        expect(await db.dbBootstrap(await db.dbCheckpoint(), seed)).toBe(true)
        const check = db.dbCheckpoint
        vi.spyOn(db, 'dbCheckpoint').mockImplementationOnce(async () => {
          const current = await check()
          attempted.resolve()
          return current
        })
        deliverHint(checkpoint.epoch)
        await attempted.promise
      } else if (boundary === 'offline') {
        window.dispatchEvent(new Event('offline'))
      } else {
        setRead.release(Response.json({}, { status: 401 }))
        await write
      }
    })
    expect(reader()).toMatchObject(
      boundary === 'offline'
        ? { ready: true, offline: true }
        : boundary === 'auth'
          ? { authFailure: 401 }
          : { ready: false },
    )
    expect(flags()).toEqual([true, false, 12])
    await act(async () => {
      if (boundary === 'offline') setRead.release(Response.json({ ...row, read: true }))
      if (boundary === 'restore') setRead.release(Response.json({}, { status: 404 }))
      await Promise.all([write, queued])
    })
    expect(reader().pool[0].starred).toBe(false)
    expect(server.patches()).toHaveLength(1)
    server.done()
  },
)

it('settles against a competing tab’s cursor without admitting a delayed preflight snapshot', async () => {
  const overlap = holdResponse()
  const server = mockFlagsServer(
    [replayPath(4), () => Response.json(changes(4, 13))],
    [patchPath, () => Response.json({ ...row, starred: true }), { starred: true }],
    [replayPath(4), overlap.respond],
    [replayPath(5), () => Response.json(changes(5, 17))],
    [replayPath(5), () => Response.json(changes(5, 17))],
  )
  const { reader, db, flags, star } = await flagsReader()
  const read = db.dbGetReaderSnapshot
  const captured = deferred<Awaited<ReturnType<typeof read>>>()
  const stale = deferred<void>()
  vi.spyOn(db, 'dbGetReaderSnapshot').mockImplementationOnce(async () => {
    const snapshot = await read()
    captured.resolve(snapshot)
    await stale.promise
    return snapshot
  })
  let write!: Promise<void>
  await act(async () => {
    write = star()
    await overlap.started
    expect(await captured.promise).toMatchObject({ cursor: 4, feeds: [{ unreadCount: 13 }] })
  })
  expect(flags()).toEqual([true, true, 12])
  await act(async () => {
    // The held response still expects cursor 4. Another tab reaches cursor 5
    // first and sees a remote unstar, even though the local PATCH succeeded.
    expect(await db.dbApplyChanges((await db.dbCheckpoint())!, changed(5, {}, 17))).toEqual({
      changed: true,
    })
    overlap.release(Response.json(changed(5, { starred: true }, 13)))
    await write
    expect(await reader().actions.syncNow()).toBe(true)
  })
  expect(flags()).toEqual([true, false, 17])
  await act(async () => stale.resolve())
  expect(flags()).toEqual([true, false, 17])
  server.done()
})
