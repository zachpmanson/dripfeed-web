import { request } from './client'
import type { View, ShowMode } from '../views'

export interface FolderRecord {
  id: number
  name: string
}

export interface FeedRecord {
  id: number
  folder_id: number | null
  url: string
  title: string
  source_title: string
  last_checked: number | null
  last_success: number | null
  poll_error: string
  full_text_enabled?: boolean
  icon_revision?: number
}

export interface ArticleRecord {
  id: number
  feed_id: number
  title: string
  url: string
  published: number | null
  read: boolean
  starred: boolean
}

export type Change = { seq: number; id: number } & (
  | { op: 'delete'; kind: 'folder' | 'feed' | 'article' }
  | { op: 'upsert'; kind: 'folder'; record: FolderRecord }
  | { op: 'upsert'; kind: 'feed'; record: FeedRecord }
  | { op: 'upsert'; kind: 'article'; record: ArticleRecord }
  | { op: 'upsert'; kind: 'feed_read'; record: { id: number; max_article_id: number } }
)

export interface Bootstrap {
  cursor: number
  folders: FolderRecord[]
  feeds: FeedRecord[]
  articles: ArticleRecord[]
  unread_counts: Record<number, number>
}

export interface ChangePage {
  changes: Change[]
  cursor: number
  has_more: boolean
  unread_counts: Record<number, number> | null
}

export const fetchBootstrap = () => request<Bootstrap>('/bootstrap?recent=10')
export const fetchChanges = (after: number) =>
  request<ChangePage>(`/changes?after=${after}&limit=200`)
export const fetchArticle = (id: number) =>
  request<ArticleRecord & { content: string; content_base?: string; attachment_url?: string }>(
    `/articles/${id}`,
  )

interface ArticleBody {
  html: string
  base_url: string
}

export const fetchFulltext = (id: number) =>
  request<ArticleBody>(`/articles/${id}/fulltext`, 'POST', {})

export const fetchArticleImages = (id: number, extracted: boolean, signal: AbortSignal) =>
  request<ArticleBody & { images: unknown }>(
    `/articles/${id}/images`,
    'POST',
    { fulltext: extracted },
    signal,
  )

export interface HistoryScope {
  key: string
  filters: Record<string, string>
}

export function historyScope(view: View, showMode: ShowMode): HistoryScope {
  const filters: Record<string, string> = {}
  if (view.kind === 'starred') filters.starred = 'true'
  if (view.kind === 'allUnread') filters.read = 'false'
  if (view.kind === 'feed' || view.kind === 'folder') {
    filters[`${view.kind}_id`] = String(view.id)
    if (showMode === 'unread') filters.read = 'false'
  }
  return { key: new URLSearchParams(filters).toString(), filters }
}

export function fetchHistory(scope: HistoryScope, before: number | undefined) {
  const params = new URLSearchParams({ ...scope.filters, limit: '50' })
  if (before !== undefined) params.set('before', String(before))
  return request<{ articles: ArticleRecord[]; next_before: number | null }>(`/articles?${params}`)
}

export const updateArticle = (id: number, flags: { read?: boolean; starred?: boolean }) =>
  request<ArticleRecord>(`/articles/${id}`, 'PATCH', flags)
export interface FeedCredentials {
  username: string
  password: string
}

export const createFeed = (url: string, folderId: number | null, credentials?: FeedCredentials) =>
  request<FeedRecord>('/feeds', 'POST', { url, folder_id: folderId, credentials })
export const renameFeed = (id: number, title: string) =>
  request<FeedRecord>(`/feeds/${id}`, 'PATCH', { title })
export const moveFeed = (id: number, folderId: number | null) =>
  request<FeedRecord>(`/feeds/${id}`, 'PATCH', { folder_id: folderId })
export const setFeedFulltext = (id: number, enabled: boolean) =>
  request<FeedRecord>(`/feeds/${id}`, 'PATCH', { full_text_enabled: enabled })
export const deleteFeed = (id: number) => request<void>(`/feeds/${id}`, 'DELETE')
export const markFeedRead = (id: number) =>
  request<void>(`/feeds/${id}/read`, 'POST', { read: true })
export const createFolder = (name: string) => request<FolderRecord>('/folders', 'POST', { name })
export const renameFolder = (id: number, name: string) =>
  request<FolderRecord>(`/folders/${id}`, 'PATCH', { name })
export const deleteFolder = (id: number) => request<void>(`/folders/${id}`, 'DELETE')
