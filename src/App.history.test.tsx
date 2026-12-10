// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ArticleRecord, Bootstrap, FeedRecord } from './api/native'

const feed: FeedRecord = {
  id: 3,
  folder_id: 1,
  url: 'https://fixture.invalid/feed',
  title: 'Scoped feed',
  source_title: '',
  last_checked: null,
  last_success: null,
  poll_error: '',
  full_text_enabled: true,
}
const article = (id: number, flags: Partial<ArticleRecord> = {}): ArticleRecord => ({
  id,
  feed_id: feed.id,
  title: `Entry ${id}`,
  url: 'https://fixture.invalid/story',
  published: id,
  read: false,
  starred: false,
  ...flags,
})
const bootstrap: Bootstrap = {
  cursor: 4,
  folders: [{ id: 1, name: 'Scoped folder' }],
  feeds: [feed, { ...feed, id: 6, title: 'Unvisited feed', folder_id: null }],
  articles: [article(70, { read: true })],
  unread_counts: { 3: 4, 6: 0 },
}
const ready = { cursor: 4, changes: [], has_more: false, unread_counts: bootstrap.unread_counts }
const seed = '/bootstrap?recent=10'
const replay = '/changes?after=4&limit=200'
const feedPage = '/articles?feed_id=3&limit=50'
const folderUnread = '/articles?folder_id=1&read=false&limit=50'
const stars = '/articles?starred=true&limit=50'
const unread = '/articles?read=false&limit=50'
const page = (articles: ArticleRecord[] = [], next_before: number | null = null) => ({
  articles,
  next_before,
})
const json = (value: unknown) => Response.json(value)
const deferred = () => {
  let respond!: (value: Response) => void
  const response = new Promise<Response>((resolve) => (respond = resolve))
  return { response, respond }
}

let root: Root
let container: HTMLDivElement
let paths: string[]
const steps: [string, (init?: RequestInit) => Response | Promise<Response>][] = []
const server = (...script: typeof steps) => steps.push(...script)

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
  localStorage.clear()
  localStorage.setItem('dripfeed.showMode', 'all')
  localStorage.setItem('dripfeed.sort', 'newest')
  history.replaceState(null, '', '/?view=all')
  paths = []
  steps.length = 0
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = input.replace(/^\/api\/v1/, '')
    paths.push(path)
    // Image loads are concurrent with extraction and are not part of the ordered history script.
    if (path.endsWith('/images')) return json({ html: '', base_url: feed.url, images: [] })
    const step = steps.shift()
    if (step?.[0] !== path) throw new Error(`Unexpected request: ${path}, expected ${step?.[0]}`)
    return step[1](init)
  })
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const mount = async () => {
  const { default: App } = await import('./App')
  await act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  )
}
const waitForUi = async (check: () => void) => {
  const until = Date.now() + 1000
  while (true) {
    // Let IndexedDB, fetch continuations and React commit between assertions.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    try {
      check()
      return
    } catch (error) {
      if (Date.now() >= until) throw error
    }
  }
}
const see = (text: string) => waitForUi(() => expect(container.textContent).toContain(text))
const click = async (selector: string) => {
  const node = container.querySelector<HTMLElement>(selector)
  expect(node, selector).not.toBeNull()
  await act(async () => node!.click())
}
const clickButton = async (text: string) => {
  const node = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.startsWith(text),
  )
  expect(node, text).toBeDefined()
  await act(async () => node!.click())
}
const back = async () => {
  await act(async () => {
    const popped = new Promise<void>((resolve) =>
      window.addEventListener('popstate', () => resolve(), { once: true }),
    )
    history.back()
    await popped
  })
}

it('tops up the visited feed in list mode, keeping its tail manual and its bodies unopened', async () => {
  const first = deferred()
  server(
    [seed, () => json(bootstrap)],
    [feedPage, () => first.response],
    [`${feedPage}&before=25`, () => json(page([article(17)]))],
    ['/articles/17', () => json({ ...article(17), content: '<p>Feed body</p>' })],
    ['/articles/17/fulltext', () => json({ html: '<p>Full body</p>', base_url: feed.url })],
  )
  await mount()
  await see('Entry 70')
  expect(paths).toEqual([seed])
  await click('[data-feed-id="3"]')
  await see('Loading…')
  expect(container.textContent).toContain('Entry 70')
  await act(async () => first.respond(json(page([article(70), article(25)], 25))))
  await see('Entry 25')
  expect(paths).toEqual([seed, feedPage])
  expect(container.querySelector('iframe')).toBeNull()

  await clickButton('Load more')
  await see('Entry 17')
  await click('nav [data-feed-focus-fallback]')
  await back()
  expect(location.search).toBe('?view=feed&nativeScope=3')
  expect(paths).toEqual([seed, feedPage, `${feedPage}&before=25`])
  const story = [...container.querySelectorAll<HTMLElement>('.item')].find((row) =>
    row.textContent?.includes('Entry 17'),
  )!
  await act(async () => story.click())
  await waitForUi(() => expect(container.querySelector('iframe')?.srcdoc).toContain('Full body'))
  await waitForUi(() => expect(paths).toContain('/articles/17/images'))
  expect(paths.filter((path) => !path.endsWith('/images'))).toEqual([
    seed,
    feedPage,
    `${feedPage}&before=25`,
    '/articles/17',
    '/articles/17/fulltext',
  ])
})

it.each(['Enter', ' '])(
  'hands list focus to the reader on %j and keeps it on failure',
  async (key) => {
    localStorage.setItem('dripfeed.singleClickRead', '1')
    history.replaceState(null, '', '/?view=allUnread')
    const patch = deferred()
    server(
      [seed, () => json({ ...bootstrap, articles: [article(70)] })],
      [unread, () => json(page())],
      [replay, () => json(ready)],
      [
        '/articles/70',
        (init) => {
          expect(init?.method).toBe('PATCH')
          expect(JSON.parse(String(init?.body))).toEqual({ read: true })
          return patch.response
        },
      ],
      ['/articles/70', () => Response.json({ error: 'Could not open article' }, { status: 503 })],
    )
    await mount()
    await waitForUi(() => {
      expect(paths).toEqual([seed, unread])
      expect(container.querySelector<HTMLElement>('.item')?.textContent).toContain('Entry 70')
    })
    const row = container.querySelector<HTMLElement>('.item')!
    await act(async () => {
      row.focus()
      expect(document.activeElement).toBe(row)
      row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    expect(row.isConnected).toBe(false)
    const heading = container.querySelector('article h2')
    expect(heading?.textContent).toBe('Entry 70')
    expect(document.activeElement).toBe(heading)

    await act(async () => patch.respond(Response.json({ error: 'Write failed' }, { status: 503 })))
    await see('Could not open article')
    expect(container.querySelector('.item')?.textContent).toContain('Entry 70')
    expect(container.querySelector('article h2')).toBe(heading)
    expect(document.activeElement).toBe(heading)
    expect(steps).toHaveLength(0)
  },
)

it('removes loaded and pending playback on Back even when the same article becomes the preview', async () => {
  const attachment = 'https://fixture.invalid/episode.mp3'
  const playback = '/articles/70/playback'
  const late = deferred()
  let pendingSignal: AbortSignal | null | undefined
  const media = () =>
    new Response('fixture', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '7' } })
  server(
    [seed, () => json(bootstrap)],
    [
      '/articles/70',
      () => json({ ...article(70), content: '<p>Cached body</p>', attachment_url: attachment }),
    ],
    ['/articles/70/fulltext', () => json({ html: '<p>Cached body</p>', base_url: feed.url })],
    [playback, media],
    [
      playback,
      (init) => {
        pendingSignal = init?.signal
        return late.response
      },
    ],
  )
  const create = vi.fn(() => 'blob:fixture')
  const revoke = vi.fn()
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    },
  )
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  await mount()
  await see('Entry 70')
  await click('.item')
  await see('Load player')
  const frame = container.querySelector('iframe')
  const expectPreview = () => {
    expect(location.search).toBe('?view=all')
    expect(container.querySelector('iframe')).toBe(frame)
    expect(frame?.srcdoc).toContain('Cached body')
    expect(container.querySelector(`[href="${attachment}"]`)).not.toBeNull()
    expect(container.querySelector('audio, video')).toBeNull()
    expect(container.textContent).not.toMatch(/(?:Load|Hide) player|Cancel player load/)
  }
  await clickButton('Load player')
  await see('Hide player')
  await back()
  expectPreview()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture')

  await click('.item')
  await clickButton('Load player')
  await waitForUi(() => expect(pendingSignal?.aborted).toBe(false))
  await back()
  expect(pendingSignal?.aborted).toBe(true)
  expectPreview()
  await act(async () => late.respond(media()))
  expectPreview()
  expect(create).toHaveBeenCalledTimes(1)
  expect(paths.filter((path) => path === playback)).toHaveLength(2)
})

it('drops a late first-page failure after another tab hydrates the same scope', async () => {
  const { dbApplyHistory, dbCheckpoint } = await import('./db')
  const { historyScope } = await import('./api/native')
  const first = deferred()
  server([seed, () => json(bootstrap)], [feedPage, () => first.response])
  await mount()
  await see('Entry 70')
  await click('[data-feed-id="3"]')
  await waitForUi(() => expect(paths).toEqual([seed, feedPage]))

  // Write directly to the shared mirror, with no notification to this tab.
  const scope = historyScope({ kind: 'feed', id: 3 }, 'all')
  expect(
    await dbApplyHistory((await dbCheckpoint())!, scope.key, undefined, page([article(25)], 25)),
  ).toBe(true)
  await act(async () =>
    first.respond(Response.json({ error: 'Late page failure' }, { status: 503 })),
  )
  await see('Entry 25')
  await see('Load more')
  expect(container.textContent).not.toContain('Retry loading items')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(paths).toEqual([seed, feedPage])
})

it('shows loading, retry and confirmed empty in newspaper folder unread, then discovers older stars and unread', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  localStorage.setItem('dripfeed.showMode', 'unread')
  const first = deferred()
  server(
    [seed, () => json(bootstrap)],
    [folderUnread, () => first.response],
    [replay, () => json(ready)],
    [folderUnread, () => json(page())],
    [stars, () => json(page([article(19, { starred: true, read: true })], 19))],
    [unread, () => json(page([article(18)]))],
  )
  await mount()
  await see('Entry 70') // All items ignores the unread-only preference.
  await click('[data-folder-id="1"]')
  await see('Loading matching items…')
  expect(container.textContent).not.toContain('No matching items.')
  await act(async () => first.respond(Response.json({ error: 'Unavailable' }, { status: 503 })))
  await see('Could not load matching items.')
  expect(paths).toEqual([seed, folderUnread])
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Unavailable')
  await click('[aria-label^="Refresh now"]')
  await waitForUi(() => {
    expect(paths).toEqual([seed, folderUnread, replay])
    expect(container.querySelector('button.syncing')).toBeNull()
  })
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Unavailable')
  await clickButton('Retry loading items')
  await see('No matching items.')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  await clickButton('Starred')
  await see('Entry 19')
  expect(container.querySelector('[data-story-id="19"]')).not.toBeNull()
  await clickButton('All unread')
  await see('Entry 18')
  await back()
  await see('Entry 19') // A hydrated scope with a live cursor is not auto-paged on return.
  expect(paths).toEqual([seed, folderUnread, replay, folderUnread, stars, unread])
})

it('preserves an unrelated write error when an explicit paging retry succeeds', async () => {
  localStorage.setItem('dripfeed.presentation', 'newspaper')
  server(
    [seed, () => json(bootstrap)],
    [feedPage, () => Response.json({ error: 'Page failed' }, { status: 503 })],
    [replay, () => json(ready)],
    ['/articles/70', () => Response.json({ error: 'Write failed' }, { status: 503 })],
    [feedPage, () => json(page([article(25)], 25))],
  )
  await mount()
  await see('Entry 70')
  await click('[data-feed-id="3"]')
  await see('Retry loading items')
  await click('[aria-label="Star: Entry 70"]')
  await see('Write failed')
  await clickButton('Retry loading items')
  await see('Entry 25')
  await see('Load more')
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Write failed')
  await click('[aria-label="Dismiss error"]')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(paths).toEqual([seed, feedPage, replay, '/articles/70', feedPage])
})

it('activates a separate feed-unread page when the show mode changes', async () => {
  const feedUnread = '/articles?feed_id=3&read=false&limit=50'
  server(
    [seed, () => json(bootstrap)],
    [feedPage, () => json(page())],
    [feedUnread, () => json(page([article(23)]))],
  )
  await mount()
  await see('Entry 70')
  await click('[data-feed-id="3"]')
  await see('up to date')
  const trigger = container.querySelector<HTMLElement>('[aria-label^="Items shown:"]')!
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  const option = () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.textContent === 'Unread only',
    )
  await waitForUi(() => expect(option()).toBeDefined())
  await act(async () => option()!.click())
  await see('Entry 23')
  expect(container.textContent).not.toContain('Entry 70')
  expect(paths).toEqual([seed, feedPage, feedUnread])
})

it('supersedes queued scopes without letting a departed request change the new view’s status', async () => {
  const first = deferred()
  server(
    [seed, () => json(bootstrap)],
    [feedPage, () => first.response],
    [stars, () => json(page([article(13, { starred: true })]))],
  )
  await mount()
  await see('Entry 70')
  await click('[data-feed-id="3"]')
  await waitForUi(() => expect(paths).toEqual([seed, feedPage]))
  await click('[data-folder-id="1"]')
  await clickButton('Starred')
  await see('Loading matching items…')
  await act(async () =>
    first.respond(Response.json({ error: 'Departed failure' }, { status: 500 })),
  )
  await see('Entry 13')
  expect(container.textContent).not.toContain('Departed failure')
  expect(paths).toEqual([seed, feedPage, stars])
})

it('defers discovery while checking or reading a warm offline cache, then retries it on validated reconnect', async () => {
  history.replaceState(null, '', '/?view=feed&nativeScope=3')
  const { dbBootstrap } = await import('./db')
  await dbBootstrap(undefined, bootstrap)
  const second = deferred()
  server(
    [
      replay,
      () => {
        throw new TypeError('Network error')
      },
    ],
    [replay, () => second.response],
    [feedPage, () => json(page([article(33)]))],
  )
  await mount()
  await see('Offline · Read-only')
  expect(container.textContent).toContain('Entry 70')
  expect(container.textContent).not.toContain('Load more')
  await click('[aria-label^="Refresh now"]')
  await waitForUi(() => expect(paths).toEqual([replay, replay]))
  await act(async () => second.respond(json(ready)))
  await see('Entry 33')
  expect(paths).toEqual([replay, replay, feedPage])
})

it.each(['feed', 'folder'])(
  'replaces an invalid %s scope after validation without dropping its uncached deep link',
  async (kind) => {
    history.replaceState(null, '', `/?view=${kind}&nativeScope=999&nativeItem=24#top`)
    const historyLength = history.length
    server(
      [seed, () => json(bootstrap)],
      ['/articles/24', () => json({ ...article(24), content: '<p>Deep link body</p>' })],
      [
        '/articles/24/fulltext',
        () => json({ html: '<p>Opened full body</p>', base_url: feed.url }),
      ],
    )
    await mount()
    await waitForUi(() =>
      expect(container.querySelector('iframe')?.srcdoc).toContain('Opened full body'),
    )
    expect(`${location.search}${location.hash}`).toBe('?view=all&nativeItem=24#top')
    expect(history.length).toBe(historyLength)
    await waitForUi(() => expect(paths).toContain('/articles/24/images'))
    expect(paths.filter((path) => !path.endsWith('/images'))).toEqual([
      seed,
      '/articles/24',
      '/articles/24/fulltext',
    ])
  },
)

it('does not discover a stamped scoped route invalidated by a cache rebuild at startup', async () => {
  const { dbBootstrap, dbCheckpoint } = await import('./db')
  await dbBootstrap(undefined, bootstrap)
  history.replaceState(
    { dripfeedNativeEpoch: (await dbCheckpoint())?.epoch },
    '',
    '/?view=feed&nativeScope=3',
  )
  server([replay, () => Response.json({}, { status: 409 })], [seed, () => json(bootstrap)])
  await mount()
  await see('Entry 70')
  expect(location.search).toBe('?view=all')
  expect(paths).toEqual([replay, seed])
})
