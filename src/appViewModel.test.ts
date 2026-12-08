import { describe, expect, it } from 'vitest'
import type { NewsFeed, NewsItem } from './api/types'
import { buildAppViewModel } from './appViewModel'

const feed: NewsFeed = {
  id: 1,
  url: 'https://example.com/rss',
  title: 'Example',
  faviconLink: null,

  folderId: 7,
  unreadCount: 0,

  link: null,
}

function item(id: number, unread = true): NewsItem {
  return {
    id,

    url: `https://example.com/${id}`,
    title: String(id),
    author: null,
    pubDate: id * 1000,

    body: `body-${id}`,
    enclosureMime: null,
    enclosureLink: null,
    mediaThumbnail: null,

    feedId: 1,
    unread,
    starred: false,

    rtl: false,
    intro: null,
  }
}

const base = {
  pool: [item(1), item(2, false)],
  feeds: new Map([[feed.id, feed]]),
  moreServer: true,
  view: { kind: 'feed', id: feed.id } as const,
  showMode: 'unread' as const,
  sortMode: 'newest' as const,
  selectedId: 2,
}

describe('buildAppViewModel', () => {
  it('builds folder membership and preserves a selected item outside the current filter', () => {
    const model = buildAppViewModel(base)

    expect(model.feedOfFolder.get(7)).toEqual(new Set([1]))
    expect(model.visibleItems.map((entry) => entry.id)).toEqual([1])
    expect(model.selected?.id).toBe(2)
    expect(model.recentBodies).toContain('body-2')
    expect(model.viewKey).toBe('feed:1:unread:newest')
  })

  it('only reports drained when native pagination is exhausted', () => {
    expect(buildAppViewModel(base).drained).toBe(false)
    expect(buildAppViewModel({ ...base, moreServer: false }).drained).toBe(true)
  })
})
