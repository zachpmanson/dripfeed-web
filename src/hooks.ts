import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { apiErrorMessage, needsSignIn, subscribeAuth } from './api/client'
import { historyScope, updateArticle } from './api/native'
import { dbCheckpoint, dbGetReaderSnapshot, type ReaderSnapshot } from './db'
import {
  loadArticle,
  loadHistory,
  loadFulltext,
  loadArticleImages,
  mutateNative,
  onStoreChange,
  syncNative,
  type RunMutation,
} from './store'
import {
  createSyncRetryState,
  recordSyncFailure,
  recordSyncSuccess,
  retryAfterOnline,
  WAKE_THROTTLE_MS,
} from './syncRetry'
import type { NewsItem } from './api/types'
import type { ShowMode, View } from './views'

const POLL_MS = 3 * 60_000
const empty: ReaderSnapshot = {
  epoch: undefined,
  items: [],
  feeds: [],
  folders: [],
  history: new Map(),
}

export type AppData = ReturnType<typeof useStore>

export interface ReaderActions {
  setRead: (item: NewsItem, unread: boolean) => Promise<void>
  setStar: (item: NewsItem, starred: boolean) => Promise<void>
}

export function useStore(view: View, showMode: ShowMode) {
  const [snapshot, setSnapshot] = useState(empty)
  const [resetCount, setResetCount] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const authFailed = useSyncExternalStore(subscribeAuth, needsSignIn)
  const active = useRef(false)
  const validated = useRef(false)
  const epoch = useRef<string | undefined>(undefined)
  const readVersion = useRef(0)
  const lastError = useRef<string | null>(null)
  const paging = useRef(false)
  const refreshing = useRef(false)

  const report = useCallback((reason: unknown) => {
    if (!active.current || needsSignIn()) return
    const message = apiErrorMessage(reason)
    if (lastError.current !== message) {
      lastError.current = message
      setError(message)
    }
  }, [])
  const refresh = useCallback(async () => {
    if (!active.current || !validated.current || needsSignIn()) return
    const seq = ++readVersion.current
    const next = await dbGetReaderSnapshot()
    if (!active.current || needsSignIn() || seq !== readVersion.current) return
    if (epoch.current && next.epoch !== epoch.current) setResetCount((n) => n + 1)
    epoch.current = next.epoch
    setSnapshot(next)
  }, [])
  const ensureSynced = useCallback(async () => {
    // Capture even the persisted checkpoint's epoch, so a 409 during startup
    // invalidates any old route before replacement items can be opened.
    if (!validated.current) epoch.current = (await dbCheckpoint())?.epoch
    await syncNative()
    if (!active.current) return
    validated.current = true
    await refresh()
    lastError.current = null
    setError(null)
  }, [refresh])

  useEffect(() => {
    if (authFailed) return
    active.current = true
    const retry = createSyncRetryState(Date.now())
    let running = false
    let cancelled = false
    const unsubscribe = onStoreChange(() => void refresh().catch(report))
    const tick = (initial = false) => {
      if (running || cancelled || needsSignIn()) return
      const now = Date.now()
      if (!initial && now < retry.nextSyncAt) return
      retry.nextSyncAt = now + WAKE_THROTTLE_MS
      running = true
      void ensureSynced()
        .then(
          () => recordSyncSuccess(retry),
          (e) => {
            if (cancelled) return
            recordSyncFailure(retry, e, Date.now())
            report(e)
          },
        )
        .finally(() => {
          running = false
        })
    }
    tick(true)
    const poll = setInterval(tick, POLL_MS)
    const wake = () => {
      if (document.visibilityState === 'visible') tick()
    }
    const online = () => {
      if (retryAfterOnline(retry, Date.now())) tick()
    }
    window.addEventListener('focus', wake)
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', wake)
    return () => {
      active.current = false
      readVersion.current += 1
      cancelled = true
      unsubscribe()
      clearInterval(poll)
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [authFailed, ensureSynced, refresh, report])

  const syncNow = useCallback(async () => {
    if (refreshing.current || needsSignIn()) return false
    refreshing.current = true
    setSyncing(true)
    try {
      await ensureSynced()
      return true
    } catch (e) {
      report(e)
      return false
    } finally {
      refreshing.current = false
      setSyncing(false)
    }
  }, [ensureSynced, report])

  const scope = historyScope(view, showMode)
  const owner = snapshot.epoch
  const loadMore = async () => {
    if (paging.current || !owner || needsSignIn()) return
    paging.current = true
    setLoadingMore(true)
    try {
      await loadHistory(owner, scope)
    } catch (e) {
      report(e)
    } finally {
      paging.current = false
      setLoadingMore(false)
    }
  }

  const mutate: RunMutation = useCallback(
    async (write) => {
      if (!owner) throw new Error('Dripfeed is not connected.')
      await mutateNative(owner, write, report)
    },
    [owner, report],
  )
  const actions = useMemo(() => {
    const change = async (id: number, flags: { read?: boolean; starred?: boolean }) => {
      try {
        await mutate(() => updateArticle(id, flags))
      } catch (e) {
        report(e)
      }
    }
    return {
      setRead: (item: NewsItem, unread: boolean) => change(item.id, { read: !unread }),
      setStar: (item: NewsItem, starred: boolean) => change(item.id, { starred }),
      openArticle: async (id: number) => {
        if (owner) await loadArticle(owner, id)
      },
      openFulltext: (id: number, automatic: boolean) =>
        owner ? loadFulltext(owner, id, automatic) : Promise.resolve(null),
      openImages: (id: number, extracted: boolean, signal: AbortSignal) =>
        owner ? loadArticleImages(owner, id, extracted, signal) : Promise.resolve(null),
      syncNow,
      clearError: () => setError(null),
    }
  }, [mutate, owner, report, syncNow])

  return {
    ready: owner !== undefined,
    epoch: owner,
    resetCount,
    pool: snapshot.items,
    feeds: new Map(snapshot.feeds.map((feed) => [feed.id, feed])),
    folders: snapshot.folders,
    moreServer:
      snapshot.history.get(scope.key) !== null &&
      (view.kind !== 'feed' || snapshot.feeds.some((feed) => feed.id === view.id)) &&
      (view.kind !== 'folder' || snapshot.feeds.some((feed) => feed.folderId === view.id)),
    error,
    authFailed,
    syncing,
    loadingMore,
    loadMore,
    actions,
    mutate,
  }
}
