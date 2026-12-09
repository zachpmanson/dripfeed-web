import type { NewsItem } from '../../api/types'

export function previewTitle(item: NewsItem): string {
  if (item.title?.trim()) return item.title
  const text = previewExcerpt(item, 120)
  return text.match(/^[^.?!]*[.?!]/)?.[0] ?? (text || '(untitled)')
}

/** Newspaper cards use synced text only, even if the reader body is cached. */
export function previewExcerpt(item: NewsItem, limit = 320): string {
  const text = item.excerpt ?? ''
  const characters = Array.from(text)
  if (characters.length <= limit) return text
  return characters.slice(0, limit).join('').trimEnd() + '…'
}
