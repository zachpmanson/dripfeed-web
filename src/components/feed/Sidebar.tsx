import { useEffect, useRef, useState } from 'react'
import { IconChevronDown } from '@tabler/icons-react'
import type { NewsFolder, NewsFeed, NewsItem } from '../../api/types'
import { starredCount } from '../../selectors'
import type { FeedMenuOptions } from './FeedContextMenu'
import { FeedSettingsModal } from './FeedSettingsModal'
import { AddModal } from './AddModal'
import FeedRow from './FeedRow'
import FolderSection from './FolderSection'
import { sidebarItemClassName } from './sidebarItemStyle'
import type { RunMutation } from '../../store'
import type { RarityInfo } from '../../rarity'
import type { View } from '../../views'
export type { View } from '../../views'

interface Props {
  feeds: Map<number, NewsFeed>
  folders: NewsFolder[]
  items: NewsItem[]
  view: View
  onSelect: (v: View) => void
  mutate?: RunMutation
  showFavicons: boolean
  rarityStats: Map<number, RarityInfo>
  /** A feed to reveal in the sidebar: expand its folder (if any) and scroll
   *  it into view. `nonce` is bumped on each request so repeat clicks on the
   *  same feed retrigger the reveal. */
  revealFeed?: { id: number; nonce: number } | null
}

const COLLAPSE_KEY = 'dripfeed.native.folders.collapsed'

export function Sidebar({
  feeds,
  folders,
  items,
  view,
  onSelect,
  mutate,
  showFavicons,
  rarityStats,
  revealFeed,
}: Props) {
  const totalStarred = starredCount(items)
  const feedEntries = [...feeds.values()].sort((a, b) => a.title.localeCompare(b.title))
  const totalUnread = feedEntries.reduce((s, f) => s + f.unreadCount, 0)

  // Sorted by folder NAME, then ungrouped ("Feeds") always last.
  // Empty folders are kept: a newly created folder must show up immediately,
  // before any feed is moved into it.
  const sortedFolders = [...folders].sort((a, b) => a.name.localeCompare(b.name))
  const ungrouped = feedEntries.filter((f) => f.folderId === null)

  const [collapsed, setCollapsed] = useState<Set<number>>(() => {
    try {
      const raw = localStorage.getItem(COLLAPSE_KEY)
      return raw ? new Set(JSON.parse(raw) as number[]) : new Set()
    } catch {
      return new Set()
    }
  })

  const [addRequest, setAddRequest] = useState<{ id: number; folderId: number } | null>(null)
  const addSequence = useRef(0)
  const closeAdd = () => setAddRequest((current) => (current === addRequest ? null : current))
  const [settingsRequest, setSettingsRequest] = useState<{ feedId: number } | null>(null)
  const settingsFeed = settingsRequest && feeds.get(settingsRequest.feedId)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  // Reveal a feed the reader's header jumped to: expand its folder if it's
  // collapsed, then scroll the feed row into view. Expansion is state set
  // just below, so defer the scroll a beat for the re-render to lay out.
  useEffect(() => {
    if (!revealFeed) return
    let cancelled = false
    const feed = revealFeed.id != null ? feeds.get(revealFeed.id) : null
    if (feed && feed.folderId !== null && collapsed.has(feed.folderId)) {
      const next = new Set(collapsed)
      next.delete(feed.folderId)
      applyCollapsed(next)
    }
    window.setTimeout(() => {
      if (cancelled) return
      const row = scrollRef.current?.querySelector(`[data-feed-id="${revealFeed.id}"]`)
      ;(row as HTMLElement | null)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }, 60)
    return () => {
      cancelled = true
    }
    // The nonce is the reveal event: unrelated feed/collapse updates should not
    // restart its delayed scroll. Read those values from the render that handles it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealFeed?.id, revealFeed?.nonce])

  const fold = (ids: Iterable<number>, into: Set<number>) => {
    for (const id of ids) into.add(id)
    return into
  }
  const applyCollapsed = (next: Set<number>) => {
    setCollapsed(next)
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next]))
  }
  const toggle = (id: number) => {
    const next = new Set(collapsed)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    applyCollapsed(next)
  }
  const allCollapsed = sortedFolders.length > 0 && sortedFolders.every((f) => collapsed.has(f.id))

  const menu: FeedMenuOptions | undefined = mutate && {
    folders,
    mutate,
    onSettings: (feedId) => setSettingsRequest({ feedId }),
  }

  return (
    <nav className="sidebar flex min-h-0 flex-col border-r border-app-border bg-app-panel">
      <div className="sidebar-toolbar flex items-center justify-between border-b border-app-border px-2.5 py-2 text-[0.7rem] tracking-wider text-app-muted uppercase">
        <span className="muted">folders</span>
        <div className="sidebar-actions flex gap-1">
          <button
            className="icon-btn inline-flex size-8 items-center justify-center rounded p-0 text-app-muted hover:bg-app-border hover:text-app-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
            title={allCollapsed ? 'Expand all folders' : 'Collapse all folders'}
            onClick={() => {
              if (allCollapsed) applyCollapsed(new Set())
              else
                applyCollapsed(
                  fold(
                    sortedFolders.map((f) => f.id),
                    new Set(),
                  ),
                )
            }}
            aria-label={allCollapsed ? 'expand all' : 'collapse all'}
          >
            <IconChevronDown
              className={`caret${allCollapsed ? ' collapsed' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
      <div className="sidebar-scroll min-h-0 overflow-y-auto p-2" ref={scrollRef}>
        <button
          data-feed-focus-fallback
          className={sidebarItemClassName(view.kind === 'all')}
          aria-current={view.kind === 'all' ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'all' })}
        >
          <span>All items</span>
        </button>
        <button
          className={sidebarItemClassName(view.kind === 'allUnread')}
          aria-current={view.kind === 'allUnread' ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'allUnread' })}
        >
          <span>All unread</span>
          <span className="count" title="Unread articles">
            {totalUnread}
          </span>
        </button>
        <button
          className={sidebarItemClassName(view.kind === 'starred')}
          aria-current={view.kind === 'starred' ? 'page' : undefined}
          onClick={() => onSelect({ kind: 'starred' })}
        >
          <span>Starred</span>
          <span className="count" title="Loaded starred articles">
            {totalStarred}
          </span>
        </button>

        {sortedFolders.map((folder) => (
          <FolderSection
            key={folder.id}
            folder={folder}
            feeds={feedEntries.filter((feed) => feed.folderId === folder.id)}
            selected={view.kind === 'folder' && view.id === folder.id}
            selectedFeedId={view.kind === 'feed' ? view.id : null}
            collapsed={collapsed.has(folder.id)}
            onSelectFolder={() => onSelect({ kind: 'folder', id: folder.id })}
            onAddFeed={() => setAddRequest({ id: ++addSequence.current, folderId: folder.id })}
            onSelectFeed={(id) => onSelect({ kind: 'feed', id })}
            onToggle={toggle}
            menu={menu}
            showFavicons={showFavicons}
            rarityStats={rarityStats}
          />
        ))}

        {ungrouped.length > 0 && (
          <div className="folder">
            <h2 className="folder-head-static m-0 mb-0.5 px-2.5 py-1.5 text-sm font-normal text-app-muted">
              Feeds
            </h2>
            {ungrouped.map((f) => (
              <FeedRow
                key={f.id}
                feed={f}
                active={view.kind === 'feed' && view.id === f.id}
                onSelect={() => onSelect({ kind: 'feed', id: f.id })}
                menu={menu}
                showFavicons={showFavicons}
                rarityInfo={rarityStats.get(f.id)}
              />
            ))}
          </div>
        )}
      </div>
      {mutate && settingsRequest && settingsFeed && (
        <FeedSettingsModal
          key={settingsFeed.id}
          feed={settingsFeed}
          mutate={mutate}
          onClose={() =>
            setSettingsRequest((current) => (current === settingsRequest ? null : current))
          }
        />
      )}
      {mutate && addRequest !== null && (
        <AddModal
          key={addRequest.id}
          folders={folders}
          mutate={mutate}
          initialFolderId={addRequest.folderId}
          onClose={closeAdd}
          onCreated={closeAdd}
        />
      )}
    </nav>
  )
}
