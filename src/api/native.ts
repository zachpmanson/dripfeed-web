import { API_PREFIX, postXml, request, requestPlayback } from './client'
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
  excerpt?: string
  author?: string
  has_thumbnail?: boolean
  bookmark?: number
  reader_bookmark?: number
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isInteger = (value: unknown): value is number => Number.isSafeInteger(value)
const isId = (value: unknown) => isInteger(value) && value > 0
const isCursor = (value: unknown) => isInteger(value) && value >= 0
const isString = (value: unknown) => typeof value === 'string'
const isBoolean = (value: unknown) => typeof value === 'boolean'
const isFolder = (row: unknown) => isRecord(row) && isId(row.id) && isString(row.name)
const isFeed = (row: unknown) =>
  isRecord(row) &&
  isId(row.id) &&
  (row.folder_id === null || isId(row.folder_id)) &&
  isString(row.url) &&
  isString(row.title) &&
  isString(row.source_title) &&
  isString(row.poll_error) &&
  (row.full_text_enabled === undefined || isBoolean(row.full_text_enabled))
const isBookmark = (value: unknown) =>
  value === undefined || (isInteger(value) && value >= 0 && value <= 100)
const isArticle = (row: unknown) =>
  isRecord(row) &&
  isId(row.id) &&
  isId(row.feed_id) &&
  isString(row.title) &&
  isString(row.url) &&
  (row.published === null || isInteger(row.published)) &&
  isBoolean(row.read) &&
  isBoolean(row.starred) &&
  isBookmark(row.bookmark) &&
  isBookmark(row.reader_bookmark) &&
  (row.excerpt === undefined || isString(row.excerpt)) &&
  (row.author === undefined || isString(row.author)) &&
  (row.has_thumbnail === undefined || isBoolean(row.has_thumbnail))
const isCounts = (value: unknown) =>
  isRecord(value) &&
  Object.entries(value).every(([id, count]) => isId(Number(id)) && isCursor(count))

function isChange(row: unknown) {
  if (!isRecord(row) || !isId(row.seq) || !isId(row.id)) return false
  if (row.op === 'delete')
    return row.kind === 'folder' || row.kind === 'feed' || row.kind === 'article'
  if (row.op !== 'upsert' || !isRecord(row.record) || row.record.id !== row.id) return false
  if (row.kind === 'folder') return isFolder(row.record)
  if (row.kind === 'feed') return isFeed(row.record)
  if (row.kind === 'article') return isArticle(row.record)
  return row.kind === 'feed_read' && isId(row.record.max_article_id)
}

function unsupported(): never {
  throw new Error('Invalid sync response. Update the native API and web preview together.')
}

export async function fetchBootstrap(): Promise<Bootstrap> {
  const data = await request<unknown>('/bootstrap?recent=10')
  if (
    !isRecord(data) ||
    !isCursor(data.cursor) ||
    !isCounts(data.unread_counts) ||
    !Array.isArray(data.folders) ||
    !data.folders.every(isFolder) ||
    !Array.isArray(data.feeds) ||
    !data.feeds.every(isFeed) ||
    !Array.isArray(data.articles) ||
    !data.articles.every(isArticle)
  )
    unsupported()
  return data as unknown as Bootstrap
}

export async function fetchChanges(after: number): Promise<ChangePage> {
  const data = await request<unknown>(`/changes?after=${after}&limit=200`)
  if (
    !isRecord(data) ||
    !isCursor(data.cursor) ||
    !isBoolean(data.has_more) ||
    (data.has_more ? data.unread_counts !== null : !isCounts(data.unread_counts)) ||
    !Array.isArray(data.changes) ||
    !data.changes.every(isChange)
  )
    unsupported()
  return data as unknown as ChangePage
}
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

export const fetchArticlePlayback = requestPlayback

export function feedIconPath(id: number, revision = 0) {
  return Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(revision) && revision > 0
    ? `${API_PREFIX}/feeds/${id}/icon?revision=${revision}`
    : ''
}

export const fetchFeedIcon = (path: string, signal: AbortSignal) =>
  fetchSmallRaster(path, signal, 16 << 10, [350, 900])

export async function fetchNewspaperThumbnailCapability(signal: AbortSignal) {
  const response = await fetch(`${API_PREFIX}/newspaper-thumbnails`, {
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal,
  })
  void response.body?.cancel().catch(() => {})
  return response.status === 204
}

export const fetchArticleThumbnail = (id: number, signal: AbortSignal) =>
  isId(id)
    ? fetchSmallRaster(`${API_PREFIX}/articles/${id}/thumbnail/large`, signal, 256 << 10)
    : Promise.resolve(null)

async function fetchSmallRaster(
  path: string,
  signal: AbortSignal,
  maxBytes: number,
  delays: number[] = [],
): Promise<Blob | null> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    const response = await fetch(path, {
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
    })
    if (
      response.ok &&
      ['image/png', 'image/jpeg'].includes(response.headers.get('Content-Type') ?? '')
    ) {
      const blob = await response.blob()
      return blob.size > 0 && blob.size <= maxBytes ? blob : null
    }
    void response.body?.cancel().catch(() => {})
    if (response.status !== 503 || attempt === delays.length || signal.aborted) break
    await new Promise<void>((resolve) => {
      function finish() {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, delays[attempt])
      signal.addEventListener('abort', finish, { once: true })
    })
  }
  return null
}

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

export const updateArticle = (
  id: number,
  edit: Partial<Pick<ArticleRecord, 'read' | 'starred' | 'bookmark' | 'reader_bookmark'>>,
) => request<ArticleRecord>(`/articles/${id}`, 'PATCH', edit)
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

const opmlCounts = [
  'feeds_added',
  'folders_added',
  'duplicate_feeds',
  'invalid_feeds',
  'unsupported_outlines',
] as const

export async function importOpml(file: File) {
  const result = await postXml<unknown>('/import/opml', file)
  if (!isRecord(result) || !opmlCounts.every((key) => isCursor(result[key]))) {
    throw new Error('Invalid OPML import response.')
  }
  return result as Record<(typeof opmlCounts)[number], number>
}
