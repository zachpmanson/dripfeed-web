import type { ReaderSnapshot } from './db'

export type ArticleFlag = 'unread' | 'starred'
export interface FlagIntent {
  readonly id: number
  readonly field: ArticleFlag
  readonly value: boolean
}

export interface PendingFlag {
  intent: FlagIntent
  // undefined: queued/in flight; 'written': PATCH succeeded; number: the
  // first complete replay after the PATCH committed at this cursor.
  confirmed?: 'written' | number
}

export function awaitingSnapshot(entry: PendingFlag, cursor: number | undefined) {
  return typeof entry.confirmed !== 'number' || cursor === undefined || entry.confirmed > cursor
}

export function projectArticleFlags(
  snapshot: ReaderSnapshot,
  pending: PendingFlag[],
  complete?: ReaderSnapshot,
) {
  const flags = new Map<number, Partial<Record<ArticleFlag, boolean>>>()
  for (const entry of pending) {
    if (!snapshot.partial && !awaitingSnapshot(entry, snapshot.cursor)) continue
    const { id, field, value } = entry.intent
    let patch = flags.get(id)
    if (!patch) flags.set(id, (patch = {}))
    patch[field] = value
  }
  if (!flags.size && !snapshot.partial) return snapshot

  // Partial pages and later reads may have newer flags than the totals. Keep
  // both sides of the count calculation from the same complete snapshot. A
  // newly discovered row has no aligned count basis until replay completes.
  const countedItems =
    snapshot.partial && complete && flags.size
      ? new Map(complete.items.filter((item) => flags.has(item.id)).map((item) => [item.id, item]))
      : undefined
  const counts =
    snapshot.partial && complete
      ? new Map(complete.feeds.map((feed) => [feed.id, feed.unreadCount]))
      : undefined
  const deltas = new Map<number, number>()
  const items = flags.size
    ? snapshot.items.map((item) => {
        const patch = flags.get(item.id)
        if (!patch) return item
        const { unread = item.unread, starred = item.starred } = patch
        const counted = snapshot.partial ? countedItems?.get(item.id) : item
        if (
          patch.unread !== undefined &&
          counted?.feedId === item.feedId &&
          unread !== counted.unread
        ) {
          deltas.set(item.feedId, (deltas.get(item.feedId) ?? 0) + (unread ? 1 : -1))
        }
        return unread === item.unread && starred === item.starred
          ? item
          : { ...item, unread, starred }
      })
    : snapshot.items
  const feeds = snapshot.feeds.map((feed) => {
    // Adjust the authoritative total; the loaded article window can be sparse.
    const total = counts?.get(feed.id) ?? feed.unreadCount
    const delta = deltas.get(feed.id)
    const unreadCount = delta ? Math.max(0, total + delta) : total
    return unreadCount === feed.unreadCount ? feed : { ...feed, unreadCount }
  })
  return { items, feeds }
}
