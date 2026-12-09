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

export function projectArticleFlags(snapshot: ReaderSnapshot, pending: PendingFlag[]) {
  const flags = new Map<number, Partial<Record<ArticleFlag, boolean>>>()
  for (const entry of pending) {
    if (!snapshot.partial && !awaitingSnapshot(entry, snapshot.cursor)) continue
    const { id, field, value } = entry.intent
    let patch = flags.get(id)
    if (!patch) flags.set(id, (patch = {}))
    patch[field] = value
  }
  if (!flags.size) return snapshot.items

  // Do not project aggregate unread totals. History can be newer than the
  // downloaded totals, so the loaded row's baseline need not match theirs.
  return snapshot.items.map((item) => {
    const patch = flags.get(item.id)
    if (!patch) return item
    const { unread = item.unread, starred = item.starred } = patch
    return unread === item.unread && starred === item.starred ? item : { ...item, unread, starred }
  })
}
