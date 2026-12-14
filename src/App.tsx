import { useEffect, useRef, useState } from 'react'
import useUrlState from './hooks/useUrlState'
import useListPreferences from './hooks/useListPreferences'
import usePresentation from './hooks/usePresentation'
import useThemePreferences from './hooks/useThemePreferences'
import { useStore } from './hooks'
import { Sidebar } from './components/feed/Sidebar'
import { ItemList } from './components/items/ItemList'
import { ItemView } from './components/reader/ItemView'
import { ReaderNoticeContext, type ReaderNotice } from './components/reader/useReaderNotice'
import { AddModal } from './components/feed/AddModal'
import { SettingsModal } from './components/settings/SettingsModal'
import AppHeader from './components/app/AppHeader'
import SyncGate from './components/app/SyncGate'
import ErrorToast from './components/app/ErrorToast'
import { buildAppViewModel } from './appViewModel'
import { fetchNewspaperThumbnailCapability } from './api/native'
import type { NewsItem } from './api/types'

export default function App() {
  const {
    view,
    setView,
    selectedId,
    setSelectedId,
    clearUnavailableItem,
    clearUnavailableScope,
    bindCache,
  } = useUrlState()
  const [readerNotice, setReaderNotice] = useState<ReaderNotice | null>(null)
  const [dismissedDetail, setDismissedDetail] = useState('')
  const [listFocusId, setListFocusId] = useState<number | null>(null)
  useEffect(() => {
    // This handoff belongs to the activation, not to later history navigation.
    if (listFocusId !== null) setListFocusId(null)
  }, [listFocusId])
  // Bumped when the reader header's feed name is clicked, so the sidebar
  // knows to reveal (expand folder + scroll) that feed in sync.
  const [revealNonce, setRevealNonce] = useState(0)
  const { sortMode, setSortMode, showMode, setShowMode } = useListPreferences()
  const { presentation, setPresentation, newspaper } = usePresentation()
  const [bound, setBound] = useState({ epoch: '', reset: 0 })
  const store = useStore(view, showMode, bound.epoch)
  const [addRequest, setAddRequest] = useState<number | null>(null)
  const addSequence = useRef(0)
  const closeAdd = () => setAddRequest((current) => (current === addRequest ? null : current))
  const [showSettings, setShowSettings] = useState(false)
  const [newspaperReload, setNewspaperReload] = useState({ key: '', nonce: 0 })
  const manualSyncPending = useRef(false)
  const refreshOwner = useRef('')

  useEffect(() => {
    if (!store.ready || store.offline) setAddRequest(null)
  }, [store.ready, store.offline])

  useEffect(() => {
    if (!store.epoch || bound.epoch === store.epoch) return
    const rebuilt = store.resetCount !== bound.reset
    bindCache(store.epoch, rebuilt)
    if (rebuilt) {
      setAddRequest(null)
      setShowSettings(false)
    }
    setBound({ epoch: store.epoch, reset: store.resetCount })
  }, [bound, store.epoch, store.resetCount, bindCache])

  const missingScope =
    store.ready &&
    !store.authFailure &&
    !store.offline &&
    bound.epoch === store.epoch &&
    ((view.kind === 'feed' && !store.feeds.has(view.id)) ||
      (view.kind === 'folder' && !store.folders.some((folder) => folder.id === view.id)))
  useEffect(() => {
    if (missingScope) clearUnavailableScope(view)
  }, [clearUnavailableScope, missingScope, view])

  const {
    uiTheme,
    articleCssMode,
    articleCss,
    showFavicons,
    showNewspaperThumbnails,
    singleClickRead,
    dimBoilerplate,
    setUiTheme,
    setArticleCssMode,
    setArticleCss,
    setShowFavicons,
    setShowNewspaperThumbnails,
    setSingleClickRead,
    setDimBoilerplate,
  } = useThemePreferences()

  const localPreview = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)
  const ready = !store.authFailure && store.ready && bound.epoch === store.epoch
  const [thumbnailEpoch, setThumbnailEpoch] = useState('')
  useEffect(() => {
    const epoch = store.epoch
    if (localPreview || window.location.protocol !== 'https:' || !ready || !epoch || store.offline)
      return
    const controller = new AbortController()
    void fetchNewspaperThumbnailCapability(controller.signal)
      .then((enabled) => {
        if (!controller.signal.aborted) setThumbnailEpoch(enabled ? epoch : '')
      })
      .catch(() => {
        if (!controller.signal.aborted) setThumbnailEpoch('')
      })
    return () => controller.abort()
  }, [localPreview, ready, store.epoch, store.offline])

  if (!ready) {
    return (
      <SyncGate
        authFailure={store.authFailure}
        error={store.error}
        onRetry={store.actions.syncNow}
      />
    )
  }

  const { pool, feeds, folders, loadingMore, offline } = store
  const thumbnailsAvailable = localPreview || (store.epoch !== '' && thumbnailEpoch === store.epoch)

  const model = buildAppViewModel({
    pool,
    feeds,
    moreServer: store.moreServer,
    view,
    showMode,
    sortMode,
    selectedId,
  })
  const {
    visibleItems,
    selected,
    recentBodies,
    rarityStats: rarStats,
    moreServer,
    drained,
    viewKey,
  } = model
  const owner = `${store.epoch}:${newspaper}:${viewKey}`
  refreshOwner.current = owner
  const syncNow = () => {
    if (manualSyncPending.current || store.syncing) return
    manualSyncPending.current = true
    void store.actions
      .syncNow()
      .then((ok) => {
        // Re-deal only after refreshed ranking arrives, and never reset a view
        // or login the user navigated to while the request was in flight.
        if (ok && newspaper && refreshOwner.current === owner) {
          setNewspaperReload((old) => ({ key: viewKey, nonce: old.nonce + 1 }))
        }
      })
      .finally(() => {
        manualSyncPending.current = false
      })
  }
  const feedTitle = (feedId: number) => feeds.get(feedId)?.title ?? `feed ${feedId}`
  const feedById = (feedId: number) => feeds.get(feedId)
  const newspaperReader = newspaper && selectedId !== null
  const unreadOnly =
    view.kind === 'allUnread' ||
    ((view.kind === 'feed' || view.kind === 'folder') && showMode === 'unread')
  // List mode may preview a cached body, but discovering metadata must not
  // open it over the network. Only an explicit selection/deep link can do so.
  const implicitId = selected?.contentLoaded ? selected.id : null
  const detailId =
    selectedId ??
    (newspaper || dismissedDetail === `${store.epoch}:${implicitId}` ? null : implicitId)
  const readerItem = selected?.id === detailId ? selected : null

  return (
    <div className="app flex h-full flex-col bg-app-bg text-app-text">
      <AppHeader
        presentation={presentation}
        onPresentationChange={setPresentation}
        showMode={showMode}
        onShowModeChange={setShowMode}
        sortMode={sortMode}
        onSortModeChange={setSortMode}
        syncing={store.syncing}
        poolLength={pool.length}
        onSync={syncNow}
        onAdd={offline ? undefined : () => setAddRequest(++addSequence.current)}
        onSettings={() => setShowSettings(true)}
      />

      {offline && (
        <p
          role="status"
          className="m-0 border-b border-app-border bg-app-panel px-4 py-2 text-sm text-app-accent"
        >
          Offline · Read-only. Showing cached articles. Use Refresh to reconnect.
        </p>
      )}
      <ErrorToast
        error={store.error ?? readerNotice?.message ?? null}
        onDismiss={store.error ? store.actions.clearError : () => setReaderNotice(null)}
      />

      {/* In list mode reserve 14rem for feeds and 15rem for the reader toolbar
          before growing the middle column beyond its 16rem minimum. */}
      <main
        className={`grid min-h-0 flex-1 ${newspaper ? 'grid-cols-[14rem_minmax(0,1fr)]' : 'grid-cols-[14rem_clamp(16rem,100%-29rem,24rem)_1fr]'}`}
      >
        <Sidebar
          key={`${store.epoch}:${Boolean(offline)}`}
          feeds={feeds}
          folders={folders}
          items={pool}
          view={view}
          mutate={offline ? undefined : store.mutate}
          showFavicons={showFavicons && !offline}
          rarityStats={rarStats}
          revealFeed={{ id: view.kind === 'feed' ? view.id : 0, nonce: revealNonce }}
          onSelect={(v) => {
            setView(v)
            setSelectedId(null)
          }}
        />
        <div className={newspaperReader ? 'hidden' : 'flex min-h-0 min-w-0 flex-col'}>
          <ItemList
            newspaper={newspaper}
            active={!newspaperReader}
            onStar={offline ? undefined : (item) => void store.actions.setStar(item, !item.starred)}
            items={visibleItems}
            windowKey={
              newspaper && newspaperReload.key === viewKey
                ? `${viewKey}:reload:${newspaperReload.nonce}`
                : viewKey
            }
            selectedId={detailId}
            feedTitle={feedTitle}
            feedById={feedById}
            showFavicons={showFavicons && !offline}
            showNewspaperThumbnails={thumbnailsAvailable && showNewspaperThumbnails && !offline}
            singleClickRead={!offline && singleClickRead}
            onSelect={(id, focusReader) => {
              if (focusReader && unreadOnly) setListFocusId(id)
              setSelectedId(id)
            }}
            onRead={
              offline
                ? undefined
                : (item: NewsItem) => void store.actions.setRead(item, !item.unread)
            }
            rarityMode={sortMode === 'rarity'}
            rarityStats={rarStats}
            emptyText={
              offline
                ? 'No matching items are cached.'
                : loadingMore
                  ? 'Loading matching items…'
                  : store.loadMoreFailed
                    ? 'Could not load matching items.'
                    : moreServer
                      ? 'No matching items loaded yet.'
                      : 'No matching items.'
            }
            onLoadMore={store.loadMore}
            loadMoreFailed={store.loadMoreFailed}
            moreServer={moreServer}
            drained={drained}
            loadingMore={loadingMore}
            autoPage={false}
          />
        </div>
        <div
          className={
            newspaper
              ? newspaperReader
                ? 'flex min-h-0 min-w-0 flex-col [&>article]:flex-1'
                : 'hidden'
              : 'contents'
          }
        >
          {(!newspaper || newspaperReader) && (
            <ReaderNoticeContext.Provider value={setReaderNotice}>
              <ItemView
                key={`${store.epoch}:${detailId}`}
                item={readerItem}
                articleId={detailId}
                readOnly={offline}
                loadArticle={offline || selectedId === null ? undefined : store.actions.openArticle}
                loadFulltext={offline ? undefined : store.actions.openFulltext}
                loadImages={offline || selectedId === null ? undefined : store.actions.openImages}
                loadPlayback={
                  offline || selectedId === null ? undefined : store.actions.openPlayback
                }
                playbackOwner={owner}
                autoExtract={
                  !offline &&
                  selectedId !== null &&
                  readerItem !== null &&
                  feeds.get(readerItem.feedId)?.fullTextEnabled === true
                }
                onUnavailableReturn={() => {
                  // Avoid immediately reopening a deleted, still-cached list default.
                  setDismissedDetail(`${store.epoch}:${detailId}`)
                  clearUnavailableItem()
                }}
                focusTitle={newspaperReader || (listFocusId !== null && listFocusId === detailId)}
                feedTitle={feedTitle}
                actions={store.actions}
                articleCssMode={articleCssMode}
                articleCss={articleCss}
                dimBoilerplate={dimBoilerplate}
                recentBodies={recentBodies}
                onFeedClick={(feedId) => {
                  setView({ kind: 'feed', id: feedId })
                  setSelectedId(null)
                  setRevealNonce(revealNonce + 1)
                }}
              />
            </ReaderNoticeContext.Provider>
          )}
        </div>
      </main>
      {!offline && addRequest !== null && (
        <AddModal
          key={addRequest}
          folders={folders}
          mutate={store.mutate}
          onClose={closeAdd}
          onCreated={closeAdd}
        />
      )}
      {showSettings && (
        <SettingsModal
          feeds={[...store.feeds.values()]}
          folders={store.folders}
          mutate={offline ? undefined : store.mutate}
          uiTheme={uiTheme}
          articleCssMode={articleCssMode}
          articleCss={articleCss}
          showFavicons={showFavicons}
          singleClickRead={singleClickRead}
          dimBoilerplate={dimBoilerplate}
          onUiTheme={setUiTheme}
          onArticleCssMode={setArticleCssMode}
          onArticleCss={setArticleCss}
          onShowFavicons={setShowFavicons}
          showNewspaperThumbnails={showNewspaperThumbnails}
          onShowNewspaperThumbnails={thumbnailsAvailable ? setShowNewspaperThumbnails : undefined}
          onSingleClickRead={setSingleClickRead}
          onDimBoilerplate={setDimBoilerplate}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  )
}
