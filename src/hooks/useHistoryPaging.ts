import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { HistoryScope } from '../api/native'
import { loadHistory } from '../store'

export default function useHistoryPaging({
  epoch,
  scope,
  before,
  enabled,
  discover,
  canRequest,
  report,
}: {
  epoch: string | undefined
  scope: HistoryScope
  before: number | null | undefined
  enabled: boolean
  discover: boolean
  canRequest: () => boolean
  report: (error: unknown) => void
}) {
  const key = enabled ? `${epoch}:${scope.key}` : null
  const [visit, setVisit] = useState({ key })
  if (key !== visit.key) setVisit({ key })
  const current = useRef<typeof visit | null>(null)
  useLayoutEffect(() => {
    current.current = visit
    return () => {
      current.current = null
    }
  }, [visit])

  const pending = useRef<typeof visit | null>(null)
  const [page, setPage] = useState<{
    visit: typeof visit
    status: 'loading' | 'done' | 'failed'
  } | null>(null)
  const status = page?.visit === visit ? page.status : 'idle'
  const moreServer = enabled && before !== null
  // Recent/replayed rows can already be visible without a bookmark. Discover
  // one page for that scope anyway, but never automatically walk its tail.
  const auto = moreServer && discover && before === undefined && status === 'idle'

  const loadMore = useCallback(async () => {
    const stillCurrent = () => current.current === visit && canRequest()
    if (!epoch || !moreServer || before === null || !stillCurrent() || pending.current === visit)
      return
    pending.current = visit
    setPage({ visit, status: 'loading' })
    let result: 'done' | 'failed' = 'done'
    try {
      const outcome = await loadHistory(epoch, scope, stillCurrent, { before })
      if (outcome === 'conflict') throw new Error('History changed while loading. Please retry.')
    } catch (error) {
      result = 'failed'
      if (stillCurrent()) report(error)
    } finally {
      if (pending.current === visit) pending.current = null
      if (stillCurrent()) setPage({ visit, status: result })
    }
  }, [before, canRequest, epoch, moreServer, report, scope, visit])

  useEffect(() => {
    if (auto) void loadMore()
  }, [auto, loadMore])

  return {
    moreServer,
    loadingMore: moreServer && (auto || status === 'loading'),
    loadMoreFailed: moreServer && status === 'failed',
    loadMore,
  }
}
