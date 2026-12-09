import { ApiError, ApiTransportError, needsSignIn } from './api/client'
import {
  fetchArticle,
  fetchArticleImages,
  fetchArticlePlayback,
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
  dbOwnsAttachment,
  dbHistoryState,
  dbRequireRestore,
  NATIVE_DB_NAME,
} from './db'

// Serialize requests that can write the mirror in this tab. IndexedDB checkpoint
// comparisons additionally prevent late results from other tabs rewinding it.
let tail: Promise<unknown> = Promise.resolve()
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.catch(() => {})
  return result
}

const listeners = new Set<(fencedEpoch?: string) => void>()
type ReplayEvent = { epoch: string; cursor: number } | { epoch: string; cursor?: never }
const replayListeners = new Set<(event: ReplayEvent) => void>()
let restoreChannel: BroadcastChannel | undefined
const openRestoreChannel = () =>
  typeof BroadcastChannel === 'function'
    ? new BroadcastChannel(`${NATIVE_DB_NAME}:restore-fence`)
    : undefined

export function onStoreChange(
  listener: (fencedEpoch?: string) => void,
  onReplay?: (event: ReplayEvent) => void,
) {
  listeners.add(listener)
  if (onReplay) replayListeners.add(onReplay)
  if (!restoreChannel) {
    restoreChannel = openRestoreChannel()
    if (restoreChannel) {
      restoreChannel.onmessage = ({ data }) => {
        if (typeof data === 'string') publish(data)
      }
    }
  }
  return () => {
    listeners.delete(listener)
    if (onReplay) replayListeners.delete(onReplay)
    if (!listeners.size) {
      restoreChannel?.close()
      restoreChannel = undefined
    }
  }
}
function publish(fencedEpoch?: string) {
  for (const listener of listeners) listener(fencedEpoch)
}
function broadcastRestoreFence(epoch: string) {
  const channel = restoreChannel ?? openRestoreChannel()
  channel?.postMessage(epoch)
  if (channel !== restoreChannel) channel?.close()
}

export class WarmCacheError extends ApiTransportError {
  constructor(
    public readonly epoch: string,
    error: ApiTransportError,
  ) {
    super(error)
  }
}

async function replay(checkForOffline = false) {
  let allowWarmCache = checkForOffline
  while (true) {
    const checkpoint = await dbCheckpoint()
    if (!checkpoint || checkpoint.restoreRequired) {
      allowWarmCache = false
      try {
        if (await dbBootstrap(checkpoint, await fetchBootstrap())) {
          publish()
          return
        }
      } catch (error) {
        if (checkpoint?.restoreRequired) publish()
        throw error
      }
      continue
    }
    let page
    try {
      page = await fetchChanges(checkpoint.cursor)
    } catch (error) {
      if (error instanceof ApiTransportError && allowWarmCache) {
        throw new WarmCacheError(checkpoint.epoch, error)
      }
      if (!(error instanceof ApiError) || error.status !== 409) throw error
      allowWarmCache = false
      if (await dbRequireRestore(checkpoint)) {
        // Notify only after the fence commits, not for a late 409 or a fence
        // that another tab already installed. Receivers never rebroadcast.
        broadcastRestoreFence(checkpoint.epoch)
        for (const listener of replayListeners) listener({ epoch: checkpoint.epoch })
        if (checkForOffline) publish(checkpoint.epoch)
      }
      continue
    }
    // Once there is an API response, a later transport failure (e.g. mid-replay)
    // is not evidence that the initial check was unable to reach the server.
    allowWarmCache = false
    const applied = await dbApplyChanges(checkpoint, page)
    if (!applied) continue
    // A completed local replay, even an empty one, can confirm writes that
    // preceded it in the queue. Intermediate pages do not carry aligned totals.
    if (!page.has_more) {
      for (const listener of replayListeners)
        listener({ epoch: checkpoint.epoch, cursor: page.cursor })
    }
    if (applied.changed) publish()
    if (!page.has_more) return
  }
}

let syncing: Promise<void> | undefined
export function syncNative() {
  if (!syncing)
    syncing = enqueue(() => replay(true)).finally(() => {
      syncing = undefined
    })
  return syncing
}

const rebuilt = 'The native cache was rebuilt. Please select the item or feed again.'

export function loadHistory(
  epoch: string,
  scope: HistoryScope,
  canRequest = () => true,
  expected?: { before: number | undefined },
) {
  return enqueue(async () => {
    let current = await dbHistoryState(scope.key)
    const before = current.before
    // A failed response never reaches the commit check. Check the same page
    // against the shared mirror before offering to retry it.
    const stillOwnsPage = async () => {
      const latest = await dbHistoryState(scope.key)
      return (
        canRequest() &&
        latest.checkpoint?.epoch === epoch &&
        !latest.checkpoint.restoreRequired &&
        latest.before === before
      )
    }
    // A queued first-page intent must not become a tail request if another
    // visit/tab hydrated the scope before this operation reached the queue.
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (
          !canRequest() ||
          current.checkpoint?.restoreRequired ||
          current.checkpoint?.epoch !== epoch ||
          current.before !== before ||
          before === null ||
          (expected && expected.before !== before)
        )
          return
        const page = await fetchHistory(scope, before)
        if (await dbApplyHistory(current.checkpoint, scope.key, before, page)) return
        // Another tab advanced the mirror. Only retry this same page, never
        // advance the other tab's bookmark or carry the request into a new epoch.
        if (attempt === 0) current = await dbHistoryState(scope.key)
      }
      if (await stillOwnsPage()) return 'conflict' as const
    } catch (error) {
      if (await stillOwnsPage()) throw error
    } finally {
      // Even if neither attempt commits, the other tab's snapshot may be newer.
      publish()
    }
  })
}

const articleRequests = new Map<string, Promise<void>>()
export function loadArticle(epoch: string, id: number, canRequest = () => true) {
  const key = `${epoch}:${id}`
  const pending = articleRequests.get(key)
  if (pending) return pending
  const task = enqueue(async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!canRequest()) return
      if (attempt > 0) await replay()
      const { checkpoint, cached } = await dbDetailState(id)
      if (checkpoint?.restoreRequired || checkpoint?.epoch !== epoch) {
        publish()
        throw new Error(rebuilt)
      }
      if (cached) {
        // Another tab can fill IndexedDB after this tab read its snapshot.
        publish()
        return
      }
      if (!canRequest()) return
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
export async function loadFulltext(
  epoch: string,
  id: number,
  automatic: boolean,
  canRequest = () => true,
) {
  const stillOwned = async () => {
    if (await dbCanLoadFulltext(epoch, id, automatic)) return canRequest() && !needsSignIn()
    publish() // The mirror may have been rebuilt/updated by another tab.
    return false
  }
  if (!(await stillOwned()) || !canRequest()) return null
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
  canRequest = () => true,
) {
  const stillOwned = async () => {
    if (!canRequest() || signal.aborted || needsSignIn()) return false
    if (await dbCanLoadFulltext(epoch, id, false)) {
      return canRequest() && !signal.aborted && !needsSignIn()
    }
    publish()
    return false
  }
  if (!(await stillOwned())) return null
  const { html, base_url, images } = await fetchArticleImages(id, extracted, signal)
  if (!(await stillOwned())) return null
  const rasters = articleRasterSources(images)
  return rasters.length ? sanitizeArticleHtml(html, base_url, rasters) : ''
}

// Playback is memory-only and never enters the mirror write queue.
export async function loadArticlePlayback(
  epoch: string,
  id: number,
  attachment: string,
  signal: AbortSignal,
  canRequest: () => boolean,
) {
  const online = () => canRequest() && !signal.aborted && !needsSignIn() && navigator.onLine
  const stillOwned = async () => {
    if (!online()) return false
    if (await dbOwnsAttachment(epoch, id, attachment)) return online()
    publish()
    return false
  }
  if (!(await stillOwned()) || !online()) return null
  const blob = await fetchArticlePlayback(id, signal)
  return (await stillOwned()) ? blob : null
}

export type RunMutation = (write: () => Promise<unknown>) => Promise<void>

export function mutateNative(
  epoch: string,
  write: () => Promise<unknown>,
  onRefreshError: (error: unknown) => void,
  canRequest = () => true,
) {
  return enqueue(async () => {
    if (!canRequest()) throw new Error('Dripfeed is not connected.')
    await replay()
    const checkpoint = await dbCheckpoint()
    if (checkpoint?.restoreRequired || checkpoint?.epoch !== epoch) throw new Error(rebuilt)
    if (!canRequest()) throw new Error('Dripfeed is not connected.')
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
