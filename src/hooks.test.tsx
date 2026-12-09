// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { act, StrictMode, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppData } from './hooks'
import type { Bootstrap } from './api/native'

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
