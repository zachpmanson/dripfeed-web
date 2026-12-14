import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError, apiErrorMessage, authStatus, needsSignIn, subscribeAuth } from './api/client'
import { historyScope, updateArticle } from './api/native'
import { dbCheckpoint, dbGetReaderSnapshot, type ReaderSnapshot } from './db'
import {
  awaitingSnapshot,
  projectArticleFlags,
  type ArticleFlag,
  type PendingFlag,
} from './articleFlags'
import {
  loadArticle,
  loadFulltext,
  loadArticleImages,
  loadArticlePlayback,
  mutateNative,
  onStoreChange,
  syncNative,
  WarmCacheError,
  type RunMutation,
} from './store'
import {
  createSyncRetryState,
  recordSyncFailure,
  recordSyncSuccess,
  retryAfterOnline,
  WAKE_THROTTLE_MS,
} from './syncRetry'
import useHistoryPaging from './hooks/useHistoryPaging'
import type { NewsItem } from './api/types'
import type { ShowMode, View } from './views'

const POLL_MS = 3 * 60_000
const cacheCheckRequired = 'The native cache needs to be checked again.'
type Checkpoint = Awaited<ReturnType<typeof dbCheckpoint>>
const isUsableEpoch = (checkpoint: Checkpoint, owner: string | undefined) =>
  checkpoint !== undefined && checkpoint.epoch === owner && !checkpoint.restoreRequired
const empty: ReaderSnapshot = {
  epoch: undefined,
  items: [],
  feeds: [],
  folders: [],
  history: new Map(),
}

export type AppData = ReturnType<typeof useStore>

export interface ReaderActions {
  setBookmark: (id: number, extracted: boolean, percent: number) => Promise<void>
  setRead: (item: NewsItem, unread: boolean) => Promise<void>
  setStar: (item: NewsItem, starred: boolean) => Promise<void>
}

export function useStore(view: View, showMode: ShowMode, routeEpoch: string) {
  const [snapshot, setSnapshot] = useState<ReaderSnapshot>(empty)
  const admitted = useRef(empty)
  const [pendingFlags, setPendingFlags] = useState<PendingFlag[]>([])
  const flags = useRef<PendingFlag[]>([])
  const flagGeneration = useRef(0)
  const localFlagFence = useRef<string>()
  const replaceFlags = useCallback((next: PendingFlag[]) => {
    flags.current = next
    setPendingFlags(next)
  }, [])
  const forgetFlags = useCallback(() => {
    flagGeneration.current += 1
    if (flags.current.length) replaceFlags([])
  }, [replaceFlags])
  const [resetCount, setResetCount] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const authFailure = useSyncExternalStore(subscribeAuth, authStatus)
  const [mode, setMode] = useState<'checking' | 'online' | 'offline' | 'blocked'>('checking')
  const access = useRef(mode)
  const check = useRef<Promise<boolean> | null>(null)
  const retry = useRef(createSyncRetryState(0))
  const active = useRef(false)
  const epoch = useRef<string | undefined>(undefined)
  const fencedEpoch = useRef<string | undefined>(undefined)
  const snapshotHints = useRef(new Set<Set<string>>())
  const readVersion = useRef(0)
  const lastError = useRef<string | null>(null)
  const refreshing = useRef(false)

  const report = useCallback((reason: unknown) => {
    if (!active.current || needsSignIn()) return
    const message = apiErrorMessage(reason)
    if (lastError.current !== message) {
      lastError.current = message
      setError(message)
    }
  }, [])
  const changeMode = useCallback(
    (next: typeof mode) => {
      if (next !== 'online') forgetFlags()
      access.current = next
      setMode(next)
    },
    [forgetFlags],
  )
  const canRequest = useCallback(
    () => active.current && access.current === 'online' && !needsSignIn(),
    [],
  )
  const acceptSnapshot = useCallback(
    (next: ReaderSnapshot) => {
      if (epoch.current && next.epoch !== epoch.current) {
        forgetFlags()
        setResetCount((n) => n + 1)
      } else if (next.epoch === admitted.current.epoch) {
        if ((next.cursor ?? 0) < (admitted.current.cursor ?? 0)) return
        // An empty tail can complete replay without advancing its cursor.
        if (next.partial && !admitted.current.partial && next.cursor === admitted.current.cursor)
          return
      }
      epoch.current = next.epoch
      admitted.current = next
      if (!next.partial) {
        const remaining = flags.current.filter((entry) => awaitingSnapshot(entry, next.cursor))
        if (remaining.length !== flags.current.length) replaceFlags(remaining)
      }
      setSnapshot(next)
    },
    [forgetFlags, replaceFlags],
  )
  const blockCache = useCallback(() => {
    fencedEpoch.current = epoch.current
    readVersion.current += 1
    if (access.current !== 'blocked') {
      changeMode('blocked')
      report(new Error(cacheCheckRequired))
    }
  }, [changeMode, report])
  const observeFence = useCallback(
    async (owner: string) => {
      // A pending read can return this epoch even if we don't own it yet.
      for (const hints of snapshotHints.current) hints.add(owner)
      const stillOwned = () =>
        active.current && !needsSignIn() && epoch.current === owner && fencedEpoch.current !== owner
      if (!stillOwned()) return
      const checkpoint = await dbCheckpoint()
      // A hint alone cannot invalidate even an already-owned epoch.
      if (stillOwned() && !isUsableEpoch(checkpoint, owner)) blockCache()
    },
    [blockCache],
  )
  const withCheckedSnapshot = useCallback(
    async <T>(finish: (next: ReaderSnapshot, checkpoint: Checkpoint) => T) => {
      const hints = new Set<string>()
      snapshotHints.current.add(hints)
      try {
        const next = await dbGetReaderSnapshot()
        const owner = next.epoch
        let checkpoint: Checkpoint
        do {
          if (owner) hints.delete(owner)
          checkpoint = await dbCheckpoint()
          // If a relevant hint arrived during validation, a matching result
          // could predate that fence. A mismatch already rules out admission.
        } while (owner && hints.has(owner) && isUsableEpoch(checkpoint, owner))
        // The final hint check and publication must not yield between them.
        return finish(next, checkpoint)
      } finally {
        snapshotHints.current.delete(hints)
      }
    },
    [],
  )
  const refresh = useCallback(async () => {
    if (!active.current || needsSignIn()) return
    if (access.current !== 'online' && access.current !== 'offline') return
    const seq = ++readVersion.current
    await withCheckedSnapshot((next, checkpoint) => {
      if (!active.current || needsSignIn() || seq !== readVersion.current) return
      if (access.current !== 'online' && access.current !== 'offline') return
      if (next.restoreRequired || !isUsableEpoch(checkpoint, next.epoch)) {
        if (!isUsableEpoch(checkpoint, epoch.current)) blockCache()
      } else if (access.current === 'offline' && next.epoch !== epoch.current) {
        blockCache()
      } else if (!next.partial || next.epoch === epoch.current) {
        acceptSnapshot(next)
      }
    })
  }, [acceptSnapshot, blockCache, withCheckedSnapshot])
  const ensureSynced = useCallback(() => {
    if (check.current) return check.current
    check.current = (async () => {
      try {
        // Capture even the persisted epoch, so a 409 during startup invalidates
        // the old route before replacement items can be opened.
        epoch.current ??= (await dbCheckpoint())?.epoch
        await syncNative()
        return await withCheckedSnapshot((next, checkpoint) => {
          if (!active.current || needsSignIn()) return false
          if (
            next.restoreRequired ||
            next.partial ||
            next.epoch === fencedEpoch.current ||
            !isUsableEpoch(checkpoint, next.epoch)
          ) {
            if (access.current === 'online' && isUsableEpoch(checkpoint, epoch.current))
              return false
            throw new Error(cacheCheckRequired)
          }
          readVersion.current += 1
          acceptSnapshot(next)
          const connected = navigator.onLine
          changeMode(connected ? 'online' : 'offline')
          lastError.current = null
          setError(null)
          recordSyncSuccess(retry.current)
          return connected
        })
      } catch (error) {
        let reason = error
        if (!active.current || needsSignIn()) return false
        recordSyncFailure(retry.current, error, Date.now())
        if (error instanceof WarmCacheError) {
          try {
            const admitted = await withCheckedSnapshot((next, checkpoint) => {
              if (!active.current || needsSignIn() || access.current === 'blocked') return false
              if (
                next.restoreRequired ||
                next.epoch !== error.epoch ||
                !isUsableEpoch(checkpoint, next.epoch)
              )
                return false
              readVersion.current += 1
              acceptSnapshot(next)
              changeMode('offline')
              lastError.current = null
              setError(null)
              return true
            })
            if (admitted || !active.current || needsSignIn()) return false
          } catch (cacheError) {
            reason = cacheError
          }
        } else if (
          error instanceof ApiError &&
          error.status === 503 &&
          canRequest() &&
          navigator.onLine &&
          flags.current.some(({ confirmed }) => confirmed !== undefined)
        ) {
          // A transient server reply is neither an offline admission nor a
          // reason to discard a successful PATCH in an already checked reader.
          try {
            const retained = await withCheckedSnapshot((next, checkpoint) => {
              const owner = admitted.current.epoch
              return (
                canRequest() &&
                navigator.onLine &&
                owner !== undefined &&
                owner === epoch.current &&
                owner !== fencedEpoch.current &&
                owner !== localFlagFence.current &&
                next.epoch === owner &&
                !next.restoreRequired &&
                isUsableEpoch(checkpoint, owner)
              )
            })
            if (retained) {
              report(error)
              return false
            }
          } catch (cacheError) {
            reason = cacheError
          }
        }
        if (!active.current || needsSignIn()) return false
        readVersion.current += 1
        changeMode('blocked')
        report(reason)
        return false
      }
    })().finally(() => {
      check.current = null
    })
    return check.current
  }, [acceptSnapshot, canRequest, changeMode, report, withCheckedSnapshot])

  useEffect(() => {
    if (authFailure) return
    active.current = true
    const unsubscribe = onStoreChange(
      (owner) => void (owner === undefined ? refresh() : observeFence(owner)).catch(report),
      ({ epoch: owner, cursor }) => {
        if (owner !== epoch.current) return
        if (cursor === undefined) {
          // The writer knows this fence committed. Quarantine flags immediately
          // without changing how the same-tab replay recovers the reader.
          localFlagFence.current = owner
          forgetFlags()
          return
        }
        if (!canRequest() || !flags.current.some((entry) => entry.confirmed === 'written')) return
        replaceFlags(
          flags.current.map((entry) =>
            entry.confirmed === 'written' ? { ...entry, confirmed: cursor } : entry,
          ),
        )
        // A no-op PATCH can be confirmed by an empty replay with no DB change.
        void refresh().catch(report)
      },
    )
    const tick = (initial = false) => {
      if (check.current || needsSignIn()) return
      const now = Date.now()
      if (!initial && now < retry.current.nextSyncAt) return
      retry.current.nextSyncAt = now + WAKE_THROTTLE_MS
      void ensureSynced()
    }
    tick(true)
    const poll = setInterval(tick, POLL_MS)
    const wake = () => {
      if (document.visibilityState === 'visible') tick()
    }
    const online = () => {
      if (retryAfterOnline(retry.current, Date.now()) || access.current === 'offline') tick(true)
    }
    const offline = () => {
      if (access.current === 'online') changeMode('offline')
    }
    window.addEventListener('focus', wake)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', wake)
    return () => {
      active.current = false
      flagGeneration.current += 1
      readVersion.current += 1
      unsubscribe()
      clearInterval(poll)
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [
    authFailure,
    canRequest,
    changeMode,
    ensureSynced,
    forgetFlags,
    observeFence,
    refresh,
    replaceFlags,
    report,
  ])

  const syncNow = useCallback(async () => {
    if (refreshing.current || needsSignIn()) return false
    refreshing.current = true
    setSyncing(true)
    try {
      return await ensureSynced()
    } finally {
      refreshing.current = false
      setSyncing(false)
    }
  }, [ensureSynced])

  const scope = useMemo(() => historyScope(view, showMode), [view, showMode])
  const owner = snapshot.epoch
  const canPage = useCallback(() => epoch.current === owner && canRequest(), [canRequest, owner])
  const { pagingError, dismissPagingError, ...historyPaging } = useHistoryPaging({
    epoch: owner,
    scope,
    before: snapshot.history.get(scope.key),
    enabled:
      mode === 'online' &&
      !authFailure &&
      owner === routeEpoch &&
      (view.kind !== 'feed' || snapshot.feeds.some((feed) => feed.id === view.id)) &&
      (view.kind !== 'folder' ||
        (snapshot.folders.some((folder) => folder.id === view.id) &&
          snapshot.feeds.some((feed) => feed.folderId === view.id))),
    discover: view.kind !== 'all',
    canRequest: canPage,
  })

  const mutate: RunMutation = useCallback(
    async (write) => {
      if (!owner || !canRequest()) throw new Error('Dripfeed is not connected.')
      await mutateNative(owner, write, report, canRequest)
    },
    [canRequest, owner, report],
  )
  const actions = useMemo(() => {
    const change = async (id: number, field: ArticleFlag, value: boolean) => {
      const generation = flagGeneration.current
      const ownsIntent = () =>
        generation === flagGeneration.current &&
        localFlagFence.current !== owner &&
        canPage() &&
        navigator.onLine
      if (!owner || !ownsIntent()) return
      const intent = { id, field, value }
      replaceFlags([...flags.current, { intent }])
      const reportIfOwned = (e: unknown) => {
        if (ownsIntent()) report(e)
      }
      try {
        await mutateNative(
          owner,
          async () => {
            await updateArticle(id, field === 'unread' ? { read: !value } : { starred: value })
            if (ownsIntent()) {
              replaceFlags(
                flags.current.map((entry) =>
                  entry.intent === intent ? { intent, confirmed: 'written' } : entry,
                ),
              )
            }
          },
          reportIfOwned,
          ownsIntent,
        )
      } catch (e) {
        if (!ownsIntent()) return
        replaceFlags(flags.current.filter((entry) => entry.intent !== intent))
        report(e)
      }
    }
    return {
      setRead: (item: NewsItem, unread: boolean) => change(item.id, 'unread', unread),
      setStar: (item: NewsItem, starred: boolean) => change(item.id, 'starred', starred),
      setBookmark: async (id: number, extracted: boolean, percent: number) => {
        const connected = () => canPage() && navigator.onLine
        if (!owner || !connected()) throw new Error('Reconnect to set a Bookmark.')
        await mutateNative(
          owner,
          () => updateArticle(id, extracted ? { reader_bookmark: percent } : { bookmark: percent }),
          report,
          connected,
        )
      },
      openArticle: async (id: number) => {
        if (owner && canRequest()) await loadArticle(owner, id, canRequest)
      },
      openFulltext: (id: number, automatic: boolean) =>
        owner && canRequest()
          ? loadFulltext(owner, id, automatic, canRequest)
          : Promise.resolve(null),
      openImages: (id: number, extracted: boolean, signal: AbortSignal) =>
        owner && canRequest()
          ? loadArticleImages(owner, id, extracted, signal, canRequest)
          : Promise.resolve(null),
      openPlayback: (id: number, attachment: string, signal: AbortSignal) =>
        owner && canPage()
          ? loadArticlePlayback(owner, id, attachment, signal, canPage)
          : Promise.resolve(null),
      syncNow,
      clearError: () => setError(null),
    }
  }, [canPage, canRequest, owner, replaceFlags, report, syncNow])

  const items = useMemo(
    () =>
      mode === 'online' && !authFailure
        ? projectArticleFlags(snapshot, pendingFlags)
        : snapshot.items,
    [authFailure, mode, pendingFlags, snapshot],
  )
  return {
    ready: owner !== undefined && (mode === 'online' || mode === 'offline'),
    offline: mode === 'offline',
    epoch: owner,
    resetCount,
    pool: items,
    feeds: new Map(snapshot.feeds.map((feed) => [feed.id, feed])),
    folders: snapshot.folders,
    ...historyPaging,
    // Sync/write errors and paging errors have separate lifetimes.
    error: error ?? pagingError,
    authFailure,
    syncing,
    actions: { ...actions, clearError: error !== null ? actions.clearError : dismissPagingError },
    mutate,
  }
}
