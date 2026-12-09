import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiErrorMessage } from '../api/client'
import type { HistoryScope } from '../api/native'
import { loadHistory } from '../store'

export default function useHistoryPaging({
  epoch,
  scope,
  before,
  enabled,
  discover,
  canRequest,
}: {
  epoch: string | undefined
  scope: HistoryScope
  before: number | null | undefined
  enabled: boolean
  discover: boolean
  canRequest: () => boolean
}) {
  const key = enabled ? `${epoch}:${scope.key}` : null
  const [visit, setVisit] = useState({ key, before })
  if (key !== visit.key || before !== visit.before) setVisit({ key, before })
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
    error?: string
  } | null>(null)
  const currentPage = page?.visit === visit ? page : null
  const status = currentPage?.status ?? 'idle'
  const moreServer = enabled && before !== null
  // Recent/replayed rows can already be visible without a bookmark. Discover
  // one page for that scope anyway, but never automatically walk its tail.
  const auto = moreServer && discover && before === undefined && status === 'idle'

  const loadMore = useCallback(async () => {
    const stillCurrent = () => current.current === visit && canRequest()
    if (!epoch || !moreServer || before === null || !stillCurrent() || pending.current === visit)
      return
    pending.current = visit
    setPage((old) => ({
      visit,
      status: 'loading',
      error: old?.visit === visit ? old.error : undefined,
    }))
    try {
      const outcome = await loadHistory(epoch, scope, stillCurrent, { before })
      if (outcome === 'conflict') throw new Error('History changed while loading. Please retry.')
      if (stillCurrent()) setPage({ visit, status: 'done' })
    } catch (error) {
      if (stillCurrent()) setPage({ visit, status: 'failed', error: apiErrorMessage(error) })
    } finally {
      if (pending.current === visit) pending.current = null
    }
  }, [before, canRequest, epoch, moreServer, scope, visit])

  const dismissPagingError = useCallback(() => {
    setPage((old) => (old?.visit === visit ? { ...old, error: undefined } : old))
  }, [visit])

  useEffect(() => {
    if (auto) void loadMore()
  }, [auto, loadMore])

  return {
    moreServer,
    loadingMore: moreServer && (auto || status === 'loading'),
    loadMoreFailed: moreServer && status === 'failed',
    loadMore,
    pagingError: currentPage?.error ?? null,
    dismissPagingError,
  }
}
