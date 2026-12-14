// Reader models, not wire formats. Article bodies are filled on demand.
export interface NewsItem {
  id: number
  feedId: number
  url: string
  title: string
  pubDate: number | null
  body: string
  contentLoaded?: boolean
  attachmentUrl?: string
  unread: boolean
  starred: boolean
  // Absent only in caches written before web Bookmark support.
  bookmarks?: { feed?: number; reader?: number }
  // Optional plaintext metadata, independent of the reader body.
  excerpt?: string
  author?: string | null
  hasThumbnail?: boolean
  rtl?: boolean
}

export interface NewsFeed {
  id: number
  url: string
  title: string
  folderId: number | null
  pollError?: string
  fullTextEnabled?: boolean
  unreadCount: number // server total at the last caught-up sync
  iconRevision?: number
  link?: string | null
}

export interface NewsFolder {
  id: number
  name: string
}
