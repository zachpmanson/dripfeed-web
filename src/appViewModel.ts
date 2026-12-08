import type { NewsFeed, NewsItem } from './api/types'
import { compareByPublication, rarityMultipliers, rarityStats, type RarityInfo } from './rarity'
import { filterView } from './selectors'
import type { ShowMode, SortMode, View } from './views'

interface AppViewModelInput {
  pool: NewsItem[]
  feeds: Map<number, NewsFeed>
  moreServer: boolean
  view: View
  showMode: ShowMode
  sortMode: SortMode
  selectedId: number | null
}

export interface AppViewModel {
  feedOfFolder: Map<number, Set<number>>
  visibleItems: NewsItem[]
  selected: NewsItem | null
  recentBodies: string[]
  rarityStats: Map<number, RarityInfo>
  moreServer: boolean
  drained: boolean
  viewKey: string
}

/** Derive all data that connects the current route/preferences to the UI. */
export function buildAppViewModel({
  pool,
  feeds,
  moreServer,
  view,
  showMode,
  sortMode,
  selectedId,
}: AppViewModelInput): AppViewModel {
  const feedOfFolder = new Map<number, Set<number>>()
  for (const feed of feeds.values()) {
    if (feed.folderId === null) continue
    let members = feedOfFolder.get(feed.folderId)
    if (!members) feedOfFolder.set(feed.folderId, (members = new Set()))
    members.add(feed.id)
  }

  const rarity = sortMode === 'rarity' ? rarityMultipliers(pool) : undefined
  const stats = rarityStats(pool)
  const visibleItems = filterView(pool, view, sortMode, showMode, rarity, feedOfFolder)
  const selected =
    (selectedId !== null &&
      (visibleItems.find((item) => item.id === selectedId) ??
        pool.find((item) => item.id === selectedId))) ||
    visibleItems[0] ||
    null
  const recentBodies = selected
    ? (() => {
        const recent = pool
          .filter((item) => item.feedId === selected.feedId)
          .sort(compareByPublication)
          .slice(0, 5)
        if (!recent.some((item) => item.id === selected.id)) recent.push(selected)
        return recent.map((item) => item.body)
      })()
    : []
  const viewKey =
    `${view.kind}:${view.kind === 'feed' || view.kind === 'folder' ? view.id : ''}` +
    `:${showMode}:${sortMode}`

  return {
    feedOfFolder,
    visibleItems,
    selected,
    recentBodies,
    rarityStats: stats,
    moreServer,
    drained: !moreServer,
    viewKey,
  }
}
