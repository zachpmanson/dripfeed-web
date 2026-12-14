// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import type { AppData } from './hooks'
import type { NewsFeed, NewsItem } from './api/types'
import {
  newspaperColumnWidth,
  estimatedStoryHeight,
} from './components/items/newspaperVirtualization'

const mocks = vi.hoisted(() => ({ store: null as AppData | null }))
vi.mock('./hooks', () => ({ useStore: () => mocks.store! }))
vi.mock('./components/feed/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('./hooks/useThemePreferences', () => ({
  default: () => ({
    articleCssMode: 'default',
    articleCss: '',
    singleClickRead: localStorage.getItem('single') === '1',
  }),
}))

let root: Root, container: HTMLDivElement
let resize: ResizeObserverCallback
let disconnected: ReturnType<typeof vi.fn>
const item = (id: number): NewsItem =>
  ({
    id,
    feedId: 1,
    title: `Story ${id}`,
    url: `https://fixture.invalid/${id}`,
    body: '<p>Safe excerpt</p>',
    contentLoaded: true,
    excerpt: 'Newspaper excerpt',
    unread: true,
    starred: false,
    pubDate: id * 1000,
    rtl: false,
  }) as NewsItem
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  localStorage.setItem('dripfeed.showMode', 'all')
  localStorage.setItem('dripfeed.sort', 'newest')
  window.history.replaceState(null, '', '/?view=all')
  disconnected = vi.fn()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect = disconnected
    },
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: ResizeObserverCallback) {
        resize = cb
      }
      observe() {}
      disconnect = disconnected
    },
  )
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  )
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  mocks.store = {
    ready: true,
    pool: Array.from({ length: 120 }, (_, i) => item(i + 1)),
    feeds: new Map([[1, { id: 1, title: 'Feed', folderId: null } as NewsFeed]]),
    folders: [],
    resetCount: 0,
    epoch: 'fixture',
    moreServer: true,
    loadMore: vi.fn(),
    actions: {
      setRead: vi.fn(async () => {}),
      setStar: vi.fn(async () => {}),
      setBookmark: vi.fn(async () => {}),
      openArticle: vi.fn(async () => {}),
      clearError: vi.fn(),
      syncNow: vi.fn(async () => true),
    },
  } as unknown as AppData
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const render = async () => {
  await act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  )
}
const click = async (selector: string) => {
  const button = container.querySelector<HTMLButtonElement>(selector)
  expect(button).not.toBeNull()
  await act(async () => button!.click())
}
const selectNewspaper = async () => {
  const button = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    (b) => b.textContent === 'Newspaper',
  )!
  await act(async () => button.click())
}
const newspaper = () => container.querySelector<HTMLUListElement>('.newspaper-chunks')!
const newspaperScroll = () => container.querySelector<HTMLDivElement>('.newspaper-scroll')!

it('switches presentation modes and preserves the preference through resize', async () => {
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('matchMedia', undefined)
  await render()
  expect(container.querySelector('.item-list')).not.toBeNull()
  expect(container.querySelector('[aria-label="Presentation"]')).not.toBeNull()
  await selectNewspaper()
  expect(newspaper()).not.toBeNull()
  expect(localStorage.getItem('dripfeed.presentation')).toBe('newspaper')
  await act(async () => {
    vi.stubGlobal('innerWidth', 360)
    window.dispatchEvent(new Event('resize'))
  })
  expect(newspaper()).not.toBeNull()
  expect(container.querySelector('[aria-label="Presentation"]')).not.toBeNull()
  expect(localStorage.getItem('dripfeed.presentation')).toBe('newspaper')
  const list = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    (button) => button.textContent === 'List',
  )!
  await act(async () => list.click())
  expect(container.querySelector('.item-list')).not.toBeNull()
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
  expect(localStorage.getItem('dripfeed.presentation')).toBe('list')
})

it('shows the lead excerpt before loading article detail', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  mocks.store!.pool[119] = { ...mocks.store!.pool[119], body: '', contentLoaded: false }
  await render()
  const lead = newspaper().querySelector('.newspaper-lead')!
  expect(lead.querySelector('.newspaper-excerpt')?.textContent).toBe('Newspaper excerpt')
  expect(container.querySelector('iframe')).toBeNull()
  expect(mocks.store!.actions.openArticle).not.toHaveBeenCalled()
  await click('.newspaper-lead [data-story-id]')
  expect(mocks.store!.actions.openArticle).toHaveBeenCalledWith(120)
})

it('rebuilds newspaper positions after manual reload settles, not while clearing or syncing', async () => {
  await render()
  await selectNewspaper()
  expect(
    container.querySelector('.newspaper-lead [data-story-id]')?.getAttribute('data-story-id'),
  ).toBe('120')
  mocks.store!.pool = mocks.store!.pool.filter((story) => story.id !== 120)
  await render()
  expect(container.querySelector('.newspaper-lead')).toBeNull()
  let finish!: (ok: boolean) => void
  mocks.store!.actions.syncNow = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve
      }),
  )
  await click('.sync')
  await click('.sync')
  expect(mocks.store!.actions.syncNow).toHaveBeenCalledTimes(1)
  mocks.store!.pool = [...mocks.store!.pool, item(121)]
  await render()
  expect(container.querySelector('.newspaper-lead')).toBeNull()
  await act(async () => finish(true))
  expect(
    container.querySelector('.newspaper-lead [data-story-id]')?.getAttribute('data-story-id'),
  ).toBe('121')
  const scroll = newspaperScroll()
  await render()
  expect(newspaperScroll()).toBe(scroll)
})

it('keeps standard list rendering intact when manually reloading', async () => {
  await render()
  const list = container.querySelector('.item-list')
  await click('.sync')
  expect(mocks.store!.actions.syncNow).toHaveBeenCalledTimes(1)
  expect(container.querySelector('.item-list')).toBe(list)
})

it('does not reset a different newspaper view when an earlier reload completes', async () => {
  await render()
  await selectNewspaper()
  let finish!: (ok: boolean) => void
  mocks.store!.actions.syncNow = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve
      }),
  )
  await click('.sync')
  await act(async () => {
    window.history.pushState(null, '', '/?view=starred')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  const otherView = newspaperScroll()
  await act(async () => finish(true))
  expect(newspaperScroll()).toBe(otherView)
})

it('loads the saved newspaper mode on a narrow window and preserves the open reader on resize', async () => {
  vi.stubGlobal('innerWidth', 360)
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  await render()
  expect(newspaper()).not.toBeNull()
  await click('[data-story-id="120"]')
  const frame = container.querySelector('iframe')
  expect(frame).not.toBeNull()
  const route = location.search
  await act(async () => {
    vi.stubGlobal('innerWidth', 1600)
    window.dispatchEvent(new Event('resize'))
  })
  expect(container.querySelector('iframe')).toBe(frame)
  expect(location.search).toBe(route)
  expect(localStorage.getItem('dripfeed.presentation')).toBe('newspaper')
})

it('requires explicit URL selection to mount the reader; returns scroll, chunks and focus without hidden paging', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  await render()
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
  expect(mocks.store!.actions.openArticle).not.toHaveBeenCalled()
  expect(mocks.store!.actions.setRead).not.toHaveBeenCalled()
  const storyIds = () =>
    [...newspaper().querySelectorAll('[data-story-id]')].map((node) =>
      Number(node.getAttribute('data-story-id')),
    )
  const initialIds = storyIds()
  expect(initialIds.length).toBeLessThanOrEqual(100)
  expect(
    newspaper().querySelector('[data-newspaper-count]')?.getAttribute('data-newspaper-count'),
  ).toBe('100')
  expect(newspaper().querySelectorAll('.newspaper')).toHaveLength(1)
  expect(newspaper().querySelectorAll('.newspaper-lead')).toHaveLength(1)
  expect(newspaper().parentElement).toBe(newspaperScroll())
  expect(newspaperScroll().classList.contains('overflow-y-auto')).toBe(true)
  expect(newspaperScroll().classList.contains('min-h-0')).toBe(true)
  expect(newspaper().classList.contains('overflow-y-auto')).toBe(false)
  expect(newspaper().classList.contains('flex-1')).toBe(false)
  expect(newspaper().classList.contains('grid')).toBe(false)
  expect(newspaper().querySelectorAll('[aria-label="Lead story"]')).toHaveLength(1)
  expect(newspaper().querySelectorAll('.newspaper-column')).toHaveLength(3)
  expect(storyIds().slice(0, 4)).toEqual([120, 119, 116, 113])
  expect([...newspaper().children].every((node) => !(node as HTMLElement).style.gridRowEnd)).toBe(
    true,
  )
  expect(
    newspaper().querySelector('[data-story-id="120"]')?.closest('ul')?.getAttribute('aria-label'),
  ).toBe('Lead story')
  expect(
    newspaper()
      .querySelector('[data-story-id="116"]')
      ?.closest('li')
      ?.classList.contains('newspaper-feature'),
  ).toBe(true)
  await act(async () => resize([], {} as ResizeObserver))
  expect(storyIds()).toEqual(initialIds)
  expect(newspaper().querySelectorAll('.newspaper-lead')).toHaveLength(1)
  const frontUrl = location.search
  newspaperScroll().scrollTop = 900
  await click('[data-story-id="120"]')
  expect(location.search).toContain('nativeItem=120')
  expect(container.querySelector('iframe')).not.toBeNull()
  expect(document.activeElement?.tagName).toBe('H2')
  expect(document.activeElement?.textContent).toBe('Story 120')
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
  expect(newspaperScroll().parentElement?.className).toBe('hidden')
  const count = newspaper().querySelectorAll('[data-story-id]').length
  // Even a queued resize delivery after disconnect must stay quiet.
  await act(async () => resize([], {} as ResizeObserver))
  expect(newspaper().querySelectorAll('[data-story-id]')).toHaveLength(count)
  expect(mocks.store!.loadMore).not.toHaveBeenCalled()
  expect(disconnected).toHaveBeenCalled()
  const header = document.activeElement!.parentElement!
  expect(header.querySelector('[aria-label="Star"]')).not.toBeNull()
  expect(header.querySelector('[aria-label="Mark read"]')).not.toBeNull()
  // Exercise useUrlState's real history/popstate wiring, not an app-only close action.
  await act(async () => {
    const popped = new Promise<void>((resolve) =>
      window.addEventListener('popstate', () => resolve(), { once: true }),
    )
    history.back()
    await popped
  })
  expect(location.search).toBe(frontUrl)
  expect(newspaperScroll().scrollTop).toBe(900)
  expect(document.activeElement?.getAttribute('data-story-id')).toBe('120')
  expect(newspaper().querySelectorAll('[data-story-id]')).toHaveLength(initialIds.length)
  expect(container.querySelector('iframe')).toBeNull()
  expect(mocks.store!.actions.setRead).not.toHaveBeenCalled()
})

it('wires read/star to existing actions, single-click-read once and retains a filtered reader selection', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  localStorage.setItem('single', '1')
  window.history.replaceState(null, '', '/?view=allUnread')
  localStorage.setItem('dripfeed.showMode', 'unread')
  await render()
  await click('[aria-label="Star: Story 120"]')
  expect(mocks.store!.actions.setStar).toHaveBeenCalledWith(mocks.store!.pool[119], true)
  await click('[aria-label="Mark read: Story 120"]')
  expect(mocks.store!.actions.setRead).toHaveBeenCalledWith(mocks.store!.pool[119], false)
  vi.mocked(mocks.store!.actions.setRead).mockClear()
  await click('[data-story-id="120"]')
  expect(mocks.store!.actions.setRead).toHaveBeenCalledTimes(1)
  mocks.store!.pool[119] = { ...mocks.store!.pool[119], unread: false }
  await render()
  expect(newspaper().querySelector('[data-story-id="120"]')).toBeNull()
  expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Safe excerpt')
})

it.each([
  // Sample each focus destination once across the two filter/action paths.
  ['read', 3],
  ['star', 1],
  ['read', 0],
] as const)(
  'recovers focused %s removal to a surviving story (remaining: %s), or the labelled empty list',
  async (action, remaining) => {
    localStorage.setItem('dripfeed.presentation', 'newspaper')
    window.history.replaceState(null, '', `/?view=${action === 'read' ? 'allUnread' : 'starred'}`)
    mocks.store!.pool = Array.from({ length: remaining + 1 }, (_, i) => ({
      ...item(i + 1),
      starred: true,
    }))
    await render()
    const id = remaining === 3 ? 3 : 1
    const label = action === 'read' ? 'Mark read' : 'Unstar'
    const button = newspaper().querySelector<HTMLButtonElement>(
      `[aria-label="${label}: Story ${id}"]`,
    )!
    await act(async () => button.focus())
    await act(async () => button.click())
    mocks.store!.pool = mocks.store!.pool.map((story) =>
      story.id === id
        ? { ...story, ...(action === 'read' ? { unread: false } : { starred: false }) }
        : story,
    )
    await render()
    expect(button.isConnected).toBe(false)
    expect(newspaper().querySelectorAll('[data-story-id]')).toHaveLength(remaining)
    if (remaining) {
      expect(document.activeElement?.getAttribute('data-story-id')).toBe('2')
    } else {
      expect(document.activeElement).toBe(newspaper())
      expect(newspaper().getAttribute('aria-label')).toBe('Newspaper stories')
    }
    expect(container.querySelector('iframe')).toBeNull()
  },
)

it('does not reclaim focus after navigation or focus moving to app chrome or a modal', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  window.history.replaceState(null, '', '/?view=allUnread')
  mocks.store!.pool = [item(1), item(2)]
  await render()
  const readButton = () =>
    newspaper().querySelector<HTMLButtonElement>('[aria-label^="Mark read"]')!
  await act(async () => readButton().focus())
  const settings = container.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!
  await act(async () => settings.focus())
  mocks.store!.pool = [item(1)]
  await render()
  expect(document.activeElement).toBe(settings)

  await act(async () => readButton().focus())
  await act(async () => settings.click())
  // This suite stubs rAF to keep list paging inert; focus the actual modal
  // control explicitly rather than relying on the library's scheduled autofocus.
  const modalFocus = document.querySelector<HTMLButtonElement>(
    '[role="dialog"] [aria-label="close"]',
  )!
  expect(modalFocus).not.toBeNull()
  await act(async () => modalFocus.focus())
  mocks.store!.pool = []
  await render()
  expect(document.activeElement).toBe(modalFocus)
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="close"]')!.click())

  mocks.store!.pool = [item(1), item(2)]
  await render()
  await act(async () => readButton().focus())
  await act(async () => {
    history.replaceState(null, '', '/?view=starred')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(document.activeElement).not.toBe(newspaper())
  expect(document.activeElement?.hasAttribute('data-story-id')).toBe(false)
})

it('honors deep links/popstate and never opens a fallback for an unavailable explicit newspaper item', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  window.history.replaceState(null, '', '/?view=all&nativeItem=25')
  await render()
  expect(container.querySelector('iframe')).not.toBeNull()
  await act(async () => {
    history.replaceState(null, '', '/?view=all')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(container.querySelector('iframe')).toBeNull()
  await act(async () => {
    history.replaceState(null, '', '/?view=all&nativeItem=99999')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(container.querySelector('iframe')).toBeNull()
  expect(mocks.store!.actions.openArticle).toHaveBeenCalledWith(99999)
})

it('bounds actual deep URL and hidden popstate selections without a Back control', async () => {
  // Fake geometry only: exercise navigation/anchor wiring, not native layout.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    let top = this.classList.contains('newspaper-chunks') ? 28 - newspaperScroll().scrollTop : 0
    const story = this.closest<HTMLElement>('.newspaper-story')
    const lead = newspaper().querySelector('.newspaper-lead')
    const leadHeight = lead
      ? 300
      : Number.parseFloat(
          newspaper().querySelector<HTMLElement>('[data-newspaper-lead-placeholder]')?.style
            .height ?? '',
        ) || 0
    const extent = (node: Element) =>
      node.classList.contains('newspaper-story')
        ? node.classList.contains('newspaper-lead')
          ? 300
          : estimatedStoryHeight(newspaperColumnWidth(900, 3))
        : Number.parseFloat((node as HTMLElement).style.height) || 0
    let h = 600
    let w = 900
    if (story) {
      const isLead = story.classList.contains('newspaper-lead')
      w = isLead ? 900 : newspaperColumnWidth(900, 3)
      h = isLead ? 300 : estimatedStoryHeight(w)
      const siblings = [...story.parentElement!.children]
      top =
        28 -
        newspaperScroll().scrollTop +
        (isLead ? 0 : leadHeight) +
        siblings.slice(0, siblings.indexOf(story)).reduce((sum, node) => sum + extent(node), 0)
    }
    return {
      top,
      bottom: top + h,
      left: 0,
      right: 900,
      width: w,
      height: h,
      x: 0,
      y: top,
      toJSON() {},
    }
  })
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  mocks.store!.pool = Array.from({ length: 10_000 }, (_, i) => item(i + 1))
  history.replaceState(null, '', '/?view=all&nativeItem=25')
  await render()
  const headlines = () => newspaper().querySelectorAll('[data-story-id]')
  expect(headlines().length).toBeLessThanOrEqual(250)
  expect(newspaper().querySelector('[data-story-id="25"]')).not.toBeNull()
  expect(newspaper().querySelector('[data-story-id="10000"]')).toBeNull()
  expect(document.activeElement?.tagName).toBe('H2')
  expect(document.activeElement?.textContent).toBe('Story 25')
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
  await act(async () => {
    history.replaceState(null, '', '/?view=all&nativeItem=5000')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(document.activeElement?.textContent).toBe('Story 5000')
  expect(newspaper().querySelector('[data-story-id="5000"]')).not.toBeNull()
  expect(newspaper().querySelector('[data-story-id="10000"]')).toBeNull()
  expect(headlines().length).toBeLessThanOrEqual(250)
  await act(async () => {
    window.dispatchEvent(new Event('resize'))
    history.replaceState(null, '', '/?view=all')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(container.querySelector('iframe')).toBeNull()
  expect(document.activeElement?.getAttribute('data-story-id')).toBe('5000')
  expect(headlines().length).toBeLessThanOrEqual(250)
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
})

it('uses invalid preferences as list and tolerates storage that throws', async () => {
  localStorage.setItem('dripfeed.presentation', 'unexpected')
  await render()
  expect(container.querySelector('.item-list')).not.toBeNull()
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked')
  })
  await selectNewspaper()
  expect(newspaper()).not.toBeNull()
  storage.mockRestore()
})

it('auto-attempts once per explicit open, never for implicit previews, and ignores a previous reader', async () => {
  const store = mocks.store!
  store.feeds.get(1)!.fullTextEnabled = true
  const pending = new Map<number, (html: string) => void>()
  const fetcher = vi.fn((id: number) => new Promise<string>((done) => pending.set(id, done)))
  store.actions.openFulltext = fetcher
  const select = async (id: number) => {
    await act(async () => {
      window.history.pushState(null, '', `/?view=all&nativeItem=${id}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
  }
  const frame = () => container.querySelector('iframe')!.srcdoc
  await render()
  expect(frame()).toContain('Safe excerpt')
  expect(fetcher).not.toHaveBeenCalled()
  await select(120)
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(120, true)
  expect(frame()).toContain('Safe excerpt')
  // Sync republishes flags without constituting a new open.
  store.pool = store.pool.map((story) => ({ ...story, starred: true }))
  await render()
  expect(fetcher).toHaveBeenCalledTimes(1)
  await select(119)
  expect(fetcher).toHaveBeenLastCalledWith(119, true)
  await act(async () => pending.get(120)!('<p>Stale result</p>'))
  expect(frame()).not.toContain('Stale result')
  await act(async () => pending.get(119)!('<p>Current full article</p>'))
  expect(frame()).toContain('Current full article')
  // A cache rebuild discards even the already resolved alternate body.
  store.epoch = 'new epoch'
  store.resetCount++
  await render()
  expect(frame()).not.toContain('Current full article')
  expect(fetcher).toHaveBeenCalledTimes(2)
})
