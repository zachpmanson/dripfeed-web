import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react'
import { parseUrlState, urlForState, type UrlState } from '../urlState'
import type { View } from '../views'

type NavigationState = UrlState & { historyMode: 'push' | 'replace' }
const defaultRoute = { view: { kind: 'all' }, selectedId: null } as const

/** Keep the open view and selected item in sync with the browser URL/history. */
export default function useUrlState() {
  const cacheEpoch = useRef<string | undefined>(undefined)
  const [state, setState] = useState<NavigationState>(() => ({
    ...parseUrlState(window.location.search),
    historyMode: 'replace',
  }))

  const setView = useCallback((value: SetStateAction<View>) => {
    setState((previous) => ({
      ...previous,
      view: typeof value === 'function' ? value(previous.view) : value,
      historyMode: 'push',
    }))
  }, [])
  const setSelectedId = useCallback((value: SetStateAction<number | null>) => {
    setState((previous) => ({
      ...previous,
      selectedId: typeof value === 'function' ? value(previous.selectedId) : value,
      historyMode: 'push',
    }))
  }, [])

  const clearUnavailableItem = useCallback(() => {
    setState((previous) => ({ ...previous, selectedId: null, historyMode: 'replace' }))
  }, [])

  const clearUnavailableScope = useCallback((view: View) => {
    // The catalog proves the scope is gone, not that a linked article is gone.
    setState((previous) =>
      previous.view === view
        ? { ...previous, view: defaultRoute.view, historyMode: 'replace' }
        : previous,
    )
  }, [])

  const bindCache = useCallback((epoch: string, rebuilt: boolean) => {
    const previous = window.history.state?.dripfeedNativeEpoch
    cacheEpoch.current = epoch
    if (rebuilt || (previous && previous !== epoch)) {
      setState({ ...defaultRoute, historyMode: 'replace' })
    } else if (previous !== epoch) {
      window.history.replaceState({ ...window.history.state, dripfeedNativeEpoch: epoch }, '')
    }
  }, [])

  // Initial/popstate cleanup replaces the current entry. Only user navigation
  // pushes; writing both values together avoids stale items on view switches.
  useEffect(() => {
    const url = urlForState(window.location.href, state)
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    const epoch = cacheEpoch.current
    const stamp = epoch ? { dripfeedNativeEpoch: epoch } : null
    if (
      state.historyMode === 'replace' &&
      (url !== current || (epoch && window.history.state?.dripfeedNativeEpoch !== epoch))
    ) {
      window.history.replaceState(
        stamp ? { ...window.history.state, ...stamp } : window.history.state,
        '',
        url,
      )
    } else if (state.historyMode === 'push' && url !== current) {
      window.history.pushState(stamp, '', url)
    }
  }, [state])

  useEffect(() => {
    const onPop = () => {
      const previous = window.history.state?.dripfeedNativeEpoch
      const route =
        previous && cacheEpoch.current && previous !== cacheEpoch.current
          ? defaultRoute
          : parseUrlState(window.location.search)
      setState({ ...route, historyMode: 'replace' })
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  return {
    view: state.view,
    setView,
    selectedId: state.selectedId,
    setSelectedId,
    clearUnavailableItem,
    clearUnavailableScope,
    bindCache,
  }
}
