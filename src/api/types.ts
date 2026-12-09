// Reader models, not wire formats. Article bodies are filled on demand.
export interface NewsItem {
  id: number
  feedId: number
  url: string
  title: string
  pubDate: number | null
  body: string
  contentLoaded?: boolean
  unread: boolean
  starred: boolean
  // Optional presentation data for local fixtures. The native API does not supply it.
  author?: string | null
  rtl?: boolean
  intro?: string | null
  enclosureMime?: string | null
  enclosureLink?: string | null
  mediaThumbnail?: string | null
}

export interface NewsFeed {
  id: number
  url: string
  title: string
  folderId: number | null
  pollError?: string
  fullTextEnabled?: boolean
  unreadCount: number // server total at the last caught-up sync
  faviconLink?: string | null
  link?: string | null
}

export interface NewsFolder {
  id: number
  name: string
}
