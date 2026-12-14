import { openDB, type DBSchema, type IDBPTransaction } from 'idb'
import type { ArticleRecord, Bootstrap, ChangePage, FeedRecord } from './api/native'
import type { NewsItem, NewsFeed, NewsFolder } from './api/types'
import { articleLink } from './articleHtml'

export const NATIVE_DB_NAME = 'dripfeed-native-v1'
export const DETAIL_CACHE_LIMIT = 24

interface Checkpoint {
  epoch: string
  cursor: number
  restoreRequired?: true
  partial?: true // article changes ahead of the last authoritative unread counts
}

interface NativeDB extends DBSchema {
  items: { key: number; value: NewsItem; indexes: { 'by-feed': number } }
  feeds: { key: number; value: NewsFeed }
  folders: { key: number; value: NewsFolder }
  sync: { key: string; value: Checkpoint }
  history: { key: string; value: number | null }
  details: {
    key: number
    value: { id: number; body: string; saved: number; attachmentUrl?: string }
    indexes: { 'by-saved': number }
  }
}

let dbPromise: ReturnType<typeof openDB<NativeDB>> | undefined
function getDB() {
  return (dbPromise ??= openDB<NativeDB>(NATIVE_DB_NAME, 2, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion === 0) {
        db.createObjectStore('items', { keyPath: 'id' }).createIndex('by-feed', 'feedId')
        db.createObjectStore('feeds', { keyPath: 'id' })
        db.createObjectStore('folders', { keyPath: 'id' })
        db.createObjectStore('sync')
        db.createObjectStore('history')
      } else {
        // Keep metadata, checkpoints and bookmarks; old preview bodies lacked
        // the current bounds, so discard them rather than migrating them.
        void (async () => {
          for (
            let cursor = await tx.objectStore('items').openCursor();
            cursor;
            cursor = await cursor.continue()
          ) {
            const item = cursor.value
            const url = articleLink(item.url)
            if (item.contentLoaded || item.body || item.url !== url) {
              delete item.contentLoaded
              await cursor.update({ ...item, url, body: '' })
            }
          }
        })().catch(async () => {
          try {
            tx.abort()
          } catch {
            /* A failed IndexedDB request may already have aborted the upgrade. */
          }
          await tx.done.catch(() => {})
        })
      }
      db.createObjectStore('details', { keyPath: 'id' }).createIndex('by-saved', 'saved')
    },
  }))
}

const checkpointKey = 'checkpoint'
const stores = ['sync', 'items', 'feeds', 'folders', 'history', 'details'] as const
const matches = (a?: Checkpoint, b?: Checkpoint) =>
  a?.epoch === b?.epoch &&
  a?.cursor === b?.cursor &&
  a?.restoreRequired === b?.restoreRequired &&
  a?.partial === b?.partial

async function writeCache<T>(
  work: (tx: IDBPTransaction<NativeDB, typeof stores, 'readwrite'>) => Promise<T>,
) {
  const tx = (await getDB()).transaction(stores, 'readwrite')
  try {
    const result = await work(tx)
    await tx.done
    return result
  } catch (error) {
    try {
      tx.abort()
    } catch {
      /* IndexedDB may already have aborted it. */
    }
    await tx.done.catch(() => {})
    throw error
  }
}

function readerItem(record: ArticleRecord): NewsItem {
  return {
    id: record.id,
    title: record.title,
    url: articleLink(record.url),
    feedId: record.feed_id,
    pubDate: record.published === null ? null : record.published * 1000,
    unread: !record.read,
    starred: record.starred,
    bookmarks: { feed: record.bookmark, reader: record.reader_bookmark },
    excerpt: record.excerpt,
    author: record.author,
    ...(record.has_thumbnail === true ? { hasThumbnail: true } : {}),
    body: '',
  }
}

const readerFeed = (record: FeedRecord, unreadCount: number): NewsFeed => ({
  id: record.id,
  url: record.url,
  title: record.title || record.source_title || record.url,
  folderId: record.folder_id,
  unreadCount,
  pollError: record.poll_error,
  fullTextEnabled: record.full_text_enabled === true,
  iconRevision: record.icon_revision,
})

export async function dbCheckpoint() {
  return (await getDB()).get('sync', checkpointKey)
}

// A failed replacement must not make a known-invalid epoch eligible on reload
// (or in another tab). Keep the old mirror intact until bootstrap commits.
export async function dbRequireRestore(expected: Checkpoint) {
  return writeCache(async (tx) => {
    const sync = tx.objectStore('sync')
    const current = await sync.get(checkpointKey)
    if (!current || current.epoch !== expected.epoch || current.restoreRequired) return false
    await sync.put({ ...current, restoreRequired: true }, checkpointKey)
    return true
  })
}

function requireUnreadCounts(counts: Bootstrap['unread_counts'] | null) {
  // Older preview APIs omit totals altogether; do not overwrite the cache with zeros.
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    throw new Error('Unread totals are missing. Update the native API and web preview together.')
  }
  return counts
}

export async function dbCanLoadFulltext(epoch: string, id: number, automatic: boolean) {
  const tx = (await getDB()).transaction(['sync', 'items', 'feeds'])
  const checkpoint = await tx.objectStore('sync').get(checkpointKey)
  const item =
    !checkpoint?.restoreRequired && checkpoint?.epoch === epoch
      ? await tx.objectStore('items').get(id)
      : undefined
  const feed = item && (await tx.objectStore('feeds').get(item.feedId))
  await tx.done
  return Boolean(feed && (!automatic || feed.fullTextEnabled === true))
}

export async function dbBootstrap(expected: Checkpoint | undefined, snapshot: Bootstrap) {
  const counts = requireUnreadCounts(snapshot.unread_counts)
  const next = { epoch: crypto.randomUUID(), cursor: snapshot.cursor }
  return writeCache(async (tx) => {
    if (!matches(await tx.objectStore('sync').get(checkpointKey), expected)) {
      return false
    }
    await Promise.all(stores.map((name) => tx.objectStore(name).clear()))
    for (const row of snapshot.folders) await tx.objectStore('folders').put(row)
    for (const row of snapshot.feeds) {
      await tx.objectStore('feeds').put(readerFeed(row, counts[row.id] ?? 0))
    }
    for (const row of snapshot.articles) await tx.objectStore('items').put(readerItem(row))
    await tx.objectStore('sync').put(next, checkpointKey)

    return true
  })
}

export async function dbApplyChanges(expected: Checkpoint, page: ChangePage) {
  const counts =
    page.has_more && page.unread_counts === null ? null : requireUnreadCounts(page.unread_counts)
  // Do not touch IndexedDB if a malformed page cannot prove its own boundary.
  let seq = expected.cursor
  for (const change of page.changes) {
    if (change.seq <= expected.cursor) continue // replay already committed
    if (change.seq <= seq) throw new Error('Changes arrived out of order.')
    if (change.op === 'upsert') {
      if (change.record?.id !== change.id) throw new Error('Invalid change record.')
      if (
        change.kind === 'feed_read' &&
        (!Number.isSafeInteger(change.record.max_article_id) || change.record.max_article_id <= 0)
      )
        throw new Error('Invalid feed read boundary.')
    }
    seq = change.seq
  }
  if (page.cursor !== seq || (page.has_more && seq === expected.cursor))
    throw new Error('Invalid change cursor.')

  return writeCache(async (tx) => {
    if (!matches(await tx.objectStore('sync').get(checkpointKey), expected)) {
      return null // another tab advanced or replaced the cache
    }
    const items = tx.objectStore('items')
    const details = tx.objectStore('details')
    const removeItem = async (id: number) => {
      await items.delete(id)
      await details.delete(id)
    }
    const feeds = tx.objectStore('feeds')
    const folders = tx.objectStore('folders')
    const history = tx.objectStore('history')
    const invalidateFolderHistory = async (id: number | null | undefined) => {
      if (id == null) return
      await history.delete(`folder_id=${id}`)
      await history.delete(`folder_id=${id}&read=false`)
    }
    for (const change of page.changes) {
      if (change.seq <= expected.cursor) continue
      const { id, kind } = change
      if (change.op === 'upsert') {
        if (kind === 'folder') await folders.put(change.record)
        if (kind === 'feed') {
          const before = await feeds.get(id)
          const next = readerFeed(change.record, before?.unreadCount ?? 0)
          if (before?.folderId !== next.folderId) {
            await invalidateFolderHistory(before?.folderId)
            await invalidateFolderHistory(next.folderId)
          }
          await feeds.put(next)
        }
        if (kind === 'article') await items.put(readerItem(change.record))
        if (kind === 'feed_read') {
          // Duplicate index keys are ordered by article ID. History/detail may
          // already have cached articles ingested after this event.
          for (
            let row = await items.index('by-feed').openCursor(id);
            row && row.primaryKey <= change.record.max_article_id;
            row = await row.continue()
          ) {
            if (row.value.unread) await row.update({ ...row.value, unread: false })
          }
        }
      } else if (kind === 'article') await removeItem(id)
      else if (kind === 'folder') {
        await folders.delete(id)
        await invalidateFolderHistory(id)
      } else if (kind === 'feed') {
        await feeds.delete(id)
        for (const key of await items.index('by-feed').getAllKeys(id)) await removeItem(key)
        await history.delete(`feed_id=${id}`)
        await history.delete(`feed_id=${id}&read=false`)
      }
    }
    const advanced = page.cursor !== expected.cursor
    let totalsChanged = false
    if (counts && !page.has_more) {
      for (const feed of await feeds.getAll()) {
        const count = counts[feed.id] ?? 0
        if (feed.unreadCount !== count) {
          await feeds.put({ ...feed, unreadCount: count })
          totalsChanged = true
        }
      }
    }
    const partial = page.has_more ? true : undefined
    const boundaryChanged = partial !== expected.partial
    if (advanced || boundaryChanged) {
      const next = { ...expected, cursor: page.cursor }
      if (partial) next.partial = partial
      else delete next.partial
      await tx.objectStore('sync').put(next, checkpointKey)
    }

    return { changed: advanced || totalsChanged || boundaryChanged }
  })
}

export async function dbHistoryState(key: string) {
  const tx = (await getDB()).transaction(['sync', 'history'])
  const [checkpoint, before] = await Promise.all([
    tx.objectStore('sync').get(checkpointKey),
    tx.objectStore('history').get(key),
  ])
  await tx.done
  return { checkpoint, before }
}

export async function dbApplyHistory(
  expected: Checkpoint,
  key: string,
  before: number | undefined,
  result: { articles: ArticleRecord[]; next_before: number | null },
) {
  return writeCache(async (tx) => {
    const history = tx.objectStore('history')
    if (
      !matches(await tx.objectStore('sync').get(checkpointKey), expected) ||
      (await history.get(key)) !== before
    ) {
      return false
    }
    const items = tx.objectStore('items')
    // Existing rows are owned by replay, not by a second stream of metadata.
    for (const row of result.articles) {
      if (!(await items.get(row.id)) && (await tx.objectStore('feeds').get(row.feed_id))) {
        await items.put(readerItem(row))
      }
    }
    await history.put(result.next_before, key)

    return true
  })
}

export async function dbApplyDetail(
  expected: Checkpoint,
  record: ArticleRecord,
  body: string,
  attachmentUrl?: string,
) {
  return writeCache(async (tx) => {
    if (
      !matches(await tx.objectStore('sync').get(checkpointKey), expected) ||
      !(await tx.objectStore('feeds').get(record.feed_id))
    ) {
      return false
    }
    const items = tx.objectStore('items')
    const current = await items.get(record.id)
    if (!current) await items.put(readerItem(record))
    else if (!current.bookmarks) {
      // Older builds replayed changes without retaining positions. Fill the gap
      // on first open, without replacing flags or advancing the sync cursor.
      await items.put({ ...current, bookmarks: readerItem(record).bookmarks })
    }
    const details = tx.objectStore('details')
    await details.put({ id: record.id, body, attachmentUrl, saved: Date.now() })
    const oldestFirst = await details.index('by-saved').getAllKeys()
    const excess = Math.max(0, oldestFirst.length - DETAIL_CACHE_LIMIT)
    for (const id of oldestFirst.filter((id) => id !== record.id).slice(0, excess)) {
      await details.delete(id)
    }
    return true
  })
}

export async function dbDetailState(id: number) {
  const tx = (await getDB()).transaction(['sync', 'details', 'items'])
  const [checkpoint, cached, item] = await Promise.all([
    tx.objectStore('sync').get(checkpointKey),
    tx.objectStore('details').getKey(id),
    tx.objectStore('items').get(id),
  ])
  await tx.done
  return { checkpoint, cached: cached !== undefined && !!item?.bookmarks }
}

export async function dbOwnsAttachment(epoch: string, id: number, attachment: string) {
  const tx = (await getDB()).transaction(['sync', 'items', 'feeds', 'details'])
  const checkpoint = await tx.objectStore('sync').get(checkpointKey)
  const item =
    !checkpoint?.restoreRequired && checkpoint?.epoch === epoch
      ? await tx.objectStore('items').get(id)
      : undefined
  const feed = item && (await tx.objectStore('feeds').get(item.feedId))
  const detail = feed && (await tx.objectStore('details').get(id))
  await tx.done
  return detail?.attachmentUrl === attachment
}

export interface ReaderSnapshot {
  epoch: string | undefined
  cursor?: number
  partial?: true
  restoreRequired?: true
  items: NewsItem[]
  feeds: NewsFeed[]
  folders: NewsFolder[]
  history: Map<string, number | null>
}

export async function dbGetReaderSnapshot(): Promise<ReaderSnapshot> {
  const tx = (await getDB()).transaction(stores, 'readonly')
  const [checkpoint, items, feeds, folders, keys, values, details] = await Promise.all([
    tx.objectStore('sync').get(checkpointKey),
    tx.objectStore('items').getAll(),
    tx.objectStore('feeds').getAll(),
    tx.objectStore('folders').getAll(),
    tx.objectStore('history').getAllKeys(),
    tx.objectStore('history').getAll(),
    tx.objectStore('details').getAll(undefined, DETAIL_CACHE_LIMIT),
  ])
  await tx.done
  const bodies = new Map(details.map((detail) => [detail.id, detail]))
  for (const item of items) {
    const detail = bodies.get(item.id)
    if (detail) {
      item.body = detail.body
      item.attachmentUrl = detail.attachmentUrl
      item.contentLoaded = true
    }
  }
  return {
    epoch: checkpoint?.epoch,
    cursor: checkpoint?.cursor,
    partial: checkpoint?.partial,
    restoreRequired: checkpoint?.restoreRequired,
    items,
    feeds,
    folders,
    history: new Map(keys.map((key, i) => [key, values[i]])),
  }
}
