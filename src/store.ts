import { ApiError, needsSignIn } from './api/client'
import {
  fetchArticle,
  fetchArticleImages,
  fetchBootstrap,
  fetchChanges,
  fetchHistory,
  fetchFulltext,
  type HistoryScope,
} from './api/native'
import { articleLink, articleRasterSources, sanitizeArticleHtml } from './articleHtml'
import {
  dbApplyChanges,
  dbApplyDetail,
  dbApplyHistory,
  dbBootstrap,
  dbCanLoadFulltext,
  dbCheckpoint,
  dbDetailState,
  dbHistoryState,
} from './db'

// Serialize requests that can write the mirror in this tab. IndexedDB checkpoint
// comparisons additionally prevent late results from other tabs rewinding it.
let tail: Promise<unknown> = Promise.resolve()
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.catch(() => {})
  return result
}

const listeners = new Set<() => void>()
export function onStoreChange(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function publish() {
  for (const listener of listeners) listener()
}

async function replay() {
  while (true) {
    const checkpoint = await dbCheckpoint()
    if (!checkpoint) {
      if (await dbBootstrap(checkpoint, await fetchBootstrap())) {
        publish()
        return
      }
      continue
    }
    let page
    try {
      page = await fetchChanges(checkpoint.cursor)
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error
      // Keep the old committed native snapshot until its replacement is ready.
      // No legacy database or preferences are opened or cleared here.
      if (await dbBootstrap(checkpoint, await fetchBootstrap())) {
        publish()
        return
      }
      continue
    }
    const applied = await dbApplyChanges(checkpoint, page)
    if (!applied) continue
    if (applied.changed) publish()
    if (!page.has_more) return
  }
}

let syncing: Promise<void> | undefined
export function syncNative() {
  if (!syncing)
    syncing = enqueue(replay).finally(() => {
      syncing = undefined
    })
  return syncing
}

const rebuilt = 'The native cache was rebuilt. Please select the item or feed again.'

export function loadHistory(epoch: string, scope: HistoryScope) {
  return enqueue(async () => {
    let current = await dbHistoryState(scope.key)
    const before = current.before
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (current.checkpoint?.epoch !== epoch || current.before !== before || before === null)
          return
        const page = await fetchHistory(scope, before)
        if (await dbApplyHistory(current.checkpoint, scope.key, before, page)) return
        // Another tab advanced the mirror. Only retry this same page, never
        // advance the other tab's bookmark or carry the request into a new epoch.
        if (attempt === 0) current = await dbHistoryState(scope.key)
      }
    } finally {
      // Even if neither attempt commits, the other tab's snapshot is newer.
      publish()
    }
  })
}

const articleRequests = new Map<string, Promise<void>>()
export function loadArticle(epoch: string, id: number) {
  const key = `${epoch}:${id}`
  const pending = articleRequests.get(key)
  if (pending) return pending
  const task = enqueue(async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await replay()
      const { checkpoint, cached } = await dbDetailState(id)
      if (checkpoint?.epoch !== epoch) {
        publish()
        throw new Error(rebuilt)
      }
      if (cached) {
        // Another tab can fill IndexedDB after this tab read its snapshot.
        publish()
        return
      }
      const record = await fetchArticle(id)
      if (record.id !== id) throw new Error('Unexpected article returned by the server.')
      const body = sanitizeArticleHtml(record.content, record.url || record.content_base || '')
      if (await dbApplyDetail(checkpoint, record, body, articleLink(record.attachment_url ?? ''))) {
        publish()
        return
      }
      // A different tab advanced the cursor, or this detail belongs to a
      // newly added feed. Reconcile before trying again; never cross epochs.
    }
    throw new Error('Article changed while opening. Please retry.')
  }).finally(() => {
    articleRequests.delete(key)
  })
  articleRequests.set(key, task)
  return task
}

// A slow publisher must never hold the serialized mirror/write queue. Unlike
// details, this variant is not applied to IndexedDB or used for list previews.
export async function loadFulltext(epoch: string, id: number, automatic: boolean) {
  const stillOwned = async () => {
    if (await dbCanLoadFulltext(epoch, id, automatic)) return !needsSignIn()
    publish() // The mirror may have been rebuilt/updated by another tab.
    return false
  }
  if (!(await stillOwned())) return null
  try {
    const { html, base_url } = await fetchFulltext(id)
    if (!(await stillOwned())) return null
    const body = sanitizeArticleHtml(html, base_url)
    if (!body.trim()) throw new Error('No readable article content.')
    return body
  } catch (e) {
    if (!(await stillOwned())) return null
    throw e
  }
}

// Render-only result, never cached with article details or fed to the list.
export async function loadArticleImages(
  epoch: string,
  id: number,
  extracted: boolean,
  signal: AbortSignal,
) {
  const stillOwned = async () => {
    if (signal.aborted || needsSignIn()) return false
    if (await dbCanLoadFulltext(epoch, id, false)) return !signal.aborted && !needsSignIn()
    publish()
    return false
  }
  if (!(await stillOwned())) return null
  const { html, base_url, images } = await fetchArticleImages(id, extracted, signal)
  if (!(await stillOwned())) return null
  const rasters = articleRasterSources(images)
  return rasters.length ? sanitizeArticleHtml(html, base_url, rasters) : ''
}

export type RunMutation = (write: () => Promise<unknown>) => Promise<void>

export function mutateNative(
  epoch: string,
  write: () => Promise<unknown>,
  onRefreshError: (error: unknown) => void,
) {
  return enqueue(async () => {
    await replay()
    if ((await dbCheckpoint())?.epoch !== epoch) throw new Error(rebuilt)
    await write()
    try {
      await replay()
    } catch (error) {
      // The write succeeded; never invite users to repeat a creation just
      // because the following mirror refresh failed.
      onRefreshError(error)
    }
    publish()
  })
}

// Existing list components can also report per-feed progress in fixtures;
// native history uses just one query per page and has no per-feed progress.
export interface LoadMoreProgress {
  added: number
  feedsPaged: number
  totalFeeds: number
}
