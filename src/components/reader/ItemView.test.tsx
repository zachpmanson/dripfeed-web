// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NewsItem } from '../../api/types'
import { ArticlePlayback } from './ArticlePlayback'
import { ItemView } from './ItemView'
import ReaderHeader from './ReaderHeader'
import { ReaderNoticeContext } from './useReaderNotice'

const actions: ComponentProps<typeof ItemView>['actions'] = {
  setRead: vi.fn(async () => {}),
  setStar: vi.fn(async () => {}),
  setBookmark: vi.fn(async () => {}),
}

function item(id = 42): NewsItem {
  return {
    id,

    url: 'https://example.com/article',
    title: `Item ${id}`,
    author: null,
    pubDate: null,

    body: 'Summary',

    feedId: 1,
    unread: true,
    starred: false,

    rtl: false,
  }
}

let root: Root
let container: HTMLDivElement

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function render(
  items: NewsItem[] = [item()],
  onFeedClick: (feedId: number) => void = () => {},
) {
  await act(async () => {
    root.render(
      <div>
        {items.map((selected, index) => (
          <ItemView
            key={index}
            item={selected}
            actions={actions}
            feedTitle={() => 'Feed'}
            articleCssMode="default"
            articleCss=""
            dimBoilerplate={false}
            recentBodies={[]}
            onFeedClick={onFeedClick}
          />
        ))}
      </div>,
    )
  })
}

it('omits Back by default and keeps a long title and all actions in the header', async () => {
  const selected = { ...item(), title: 'LongHeadline'.repeat(80) }
  await render([selected])
  expect(container.querySelector('[aria-label="Back"]')).toBeNull()
  const heading = container.querySelector('h2')!
  expect(heading.textContent).toBe(selected.title)
  expect(heading.classList.contains('min-w-0')).toBe(true)
  expect(heading.classList.contains('[overflow-wrap:anywhere]')).toBe(true)
  const header = heading.parentElement!
  expect(header.querySelector('[aria-label="Star"]')).not.toBeNull()
  expect(header.querySelector('[aria-label="Mark read"]')).not.toBeNull()
  expect(container.querySelector('article')?.firstElementChild).toBe(header)
})

it('uses the newspaper serif for the reader title without changing article typography', async () => {
  await act(async () => {
    root.render(
      <ItemView
        item={item()}
        actions={actions}
        feedTitle={() => 'Feed'}
        articleCssMode="default"
        articleCss=""
        dimBoilerplate={false}
        recentBodies={[]}
        onFeedClick={() => {}}
      />,
    )
  })
  const heading = container.querySelector('h2')!
  expect(heading.classList.contains("font-['Paper_Serif',Georgia,serif]")).toBe(true)
  expect(heading.classList.contains('font-normal')).toBe(true)
  expect(heading.classList.contains('font-bold')).toBe(false)
  const articleHtml = container.querySelector('iframe')!.srcdoc
  expect(articleHtml).toContain(
    "font-family: Charter, 'Bitstream Charter', 'Sitka Text', Cambria, serif",
  )
  expect(articleHtml).not.toContain('Paper Serif')
})

it('shows the synced byline as text in reader chrome and omits an absent author', async () => {
  const author = 'Ada <News>'
  await render([{ ...item(), author }])
  expect(container.querySelector('article')?.textContent).toContain(`by ${author}`)
  expect(container.querySelector('news')).toBeNull()
  expect(container.querySelector('iframe')?.srcdoc).not.toContain(author)
  await render()
  expect(container.querySelector('article')?.textContent).not.toContain('by ')
})

it('lets a very long byline truncate before the feed button and keeps the button operable', async () => {
  const author = 'Ada<News>'.repeat(28)
  const feedClick = vi.fn()
  const selected = { ...item(), author, pubDate: 1_720_000_000_000 }
  await render([selected], feedClick)
  const feed = container.querySelector<HTMLButtonElement>('button[title="Feed — show this feed"]')!
  const byline = feed.nextElementSibling!
  expect(feed.classList.contains('shrink-0')).toBe(true)
  expect(feed.classList.contains('max-w-1/2')).toBe(true)
  expect(byline.classList.contains('min-w-0')).toBe(true)
  expect(byline.classList.contains('truncate')).toBe(true)
  expect(byline.textContent).toBe(`by ${author}`)
  expect(byline.getAttribute('title')).toBe(author)
  feed.focus()
  expect(document.activeElement).toBe(feed)
  await act(async () => feed.click())
  expect(feedClick).toHaveBeenCalledWith(selected.feedId)
})

it('reader Tabler filled/outline states preserve mark-read and star actions', async () => {
  const selected = item()
  const renderHeader = (story = selected) =>
    root.render(<ReaderHeader item={story} actions={actions} focusTitle />)
  await act(async () => renderHeader())
  expect(document.activeElement).toBe(container.querySelector('h2'))
  const read = container.querySelector<HTMLButtonElement>('[aria-label="Mark read"]')!
  expect(read.querySelector('svg.tabler-icon-circle-filled')?.getAttribute('aria-hidden')).toBe(
    'true',
  )
  await act(async () => read.click())
  expect(actions.setRead).toHaveBeenLastCalledWith(selected, false)
  const star = container.querySelector<HTMLButtonElement>('[aria-label="Star"]')!
  expect(star.querySelector('svg.tabler-icon-star')?.getAttribute('aria-hidden')).toBe('true')
  await act(async () => star.click())
  expect(actions.setStar).toHaveBeenLastCalledWith(selected, true)
  const changed = { ...selected, unread: false, starred: true }
  await act(async () => renderHeader(changed))
  const unread = container.querySelector<HTMLButtonElement>('[aria-label="Mark unread"]')!
  expect(unread.querySelector('svg.tabler-icon-circle')).not.toBeNull()
  expect(unread.querySelector('svg.tabler-icon-circle-filled')).toBeNull()
  await act(async () => unread.click())
  expect(actions.setRead).toHaveBeenLastCalledWith(changed, true)
  const unstar = container.querySelector<HTMLButtonElement>('[aria-label="Unstar"]')!
  expect(unstar.querySelector('svg.tabler-icon-star-filled')).not.toBeNull()
  await act(async () => unstar.click())
  expect(actions.setStar).toHaveBeenLastCalledWith(changed, false)
})

it('loads media automatically and ignores a late result after navigation', async () => {
  const pending = new Map<number, (body: string) => void>()
  const loadImages = vi.fn<
    (id: number, extracted: boolean, signal: AbortSignal) => Promise<string>
  >((id) => new Promise((done) => pending.set(id, done)))
  const select = (id: number, loaded = true) =>
    act(async () =>
      root.render(
        <ItemView
          key={id}
          item={{ ...item(id), body: `Excerpt ${id}`, contentLoaded: loaded }}
          actions={actions}
          loadImages={loadImages}
          feedTitle={() => 'Feed'}
          articleCssMode="default"
          articleCss=""
          dimBoilerplate={false}
          recentBodies={[]}
          onFeedClick={() => {}}
        />,
      ),
    )
  await select(1, false)
  expect(loadImages).not.toHaveBeenCalled()
  await select(1)
  expect(loadImages).toHaveBeenCalledTimes(1)
  const [id, extracted, signal] = loadImages.mock.calls[0]
  expect([id, extracted, signal.aborted]).toEqual([1, false, false])
  await select(2)
  expect(signal.aborted).toBe(true)
  expect(loadImages).toHaveBeenCalledTimes(2)
  await act(async () => pending.get(1)!('Late media'))
  expect(container.querySelector('iframe')!.srcdoc).toContain('Excerpt 2')
  expect(container.querySelector('iframe')!.srcdoc).not.toMatch(/Late media|img-src/)
  await act(async () => pending.get(2)!('<p>Current media</p>'))
  expect(container.querySelector('iframe')!.srcdoc).toContain('Current media')
})

it('only mounts trusted opt-in playback and disposes URLs on error, offline and ownership change', async () => {
  const attachment = 'https://example.com/fixture.mp3'
  let complete!: (blob: Blob) => void
  const loadPlayback = vi.fn<
    (id: number, attachment: string, signal: AbortSignal) => Promise<Blob>
  >(
    () =>
      new Promise((resolve) => {
        complete = resolve
      }),
  )
  const create = vi.fn().mockReturnValueOnce('blob:fixture-1').mockReturnValueOnce('blob:fixture-2')
  const revoke = vi.fn()
  // jsdom does not implement object URLs or native decoding.
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    },
  )
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const reset = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  try {
    const publish = vi.fn()
    const select = (id: number, owner = 'first view', url = attachment, loaded = true) =>
      act(async () =>
        root.render(
          <ReaderNoticeContext.Provider value={publish}>
            <ItemView
              item={{ ...item(id), contentLoaded: loaded, attachmentUrl: url }}
              actions={actions}
              loadPlayback={loadPlayback}
              playbackOwner={owner}
              feedTitle={() => 'Feed'}
              articleCssMode="default"
              articleCss=""
              dimBoilerplate={false}
              recentBodies={[]}
              onFeedClick={() => {}}
            />
          </ReaderNoticeContext.Provider>,
        ),
      )
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((el) => el.textContent === label)
    await select(1, 'first view', '')
    expect(button('Load player')).toBeUndefined()
    await select(1, 'first view', attachment, false)
    expect(button('Load player')).toBeUndefined()
    await select(1)
    expect(loadPlayback).not.toHaveBeenCalled()
    const iframeSource = container.querySelector('iframe')?.srcdoc
    await act(async () => button('Load player')!.click())
    const [id, url, first] = loadPlayback.mock.calls[0]
    expect([id, url, first.aborted]).toEqual([1, attachment, false])
    await act(async () => complete(new Blob(['fixture'], { type: 'audio/mpeg' })))
    const audio = container.querySelector('audio')!
    expect(audio.controls).toBe(true)
    expect(audio.autoplay).toBe(false)
    expect(audio.getAttribute('src')).toBe('blob:fixture-1')
    expect(container.querySelector('iframe')?.srcdoc).toBe(iframeSource)
    const fallback = container.querySelector('a[href="https://example.com/fixture.mp3"]')!
    expect(fallback.getAttribute('rel')).toBe('noopener noreferrer')
    await act(async () => {
      audio.dispatchEvent(new Event('error'))
    })
    expect(container.querySelector('audio')).toBeNull()
    expect(publish).toHaveBeenCalledWith({ message: expect.stringMatching(/Playback unavailable/) })
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture-1')
    await act(async () => button('Load player')!.click())
    await act(async () => complete(new Blob(['fixture'], { type: 'video/mp4' })))
    const video = container.querySelector('video')!
    expect(video.playsInline).toBe(true)
    expect(video.controls).toBe(true)
    online.mockReturnValue(false)
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(container.querySelector('video')).toBeNull()
    expect(button('Load player')).toBeUndefined()
    expect(revoke.mock.calls).toEqual([['blob:fixture-1'], ['blob:fixture-2']])
    expect(pause).toHaveBeenCalledTimes(2)
    expect(reset).toHaveBeenCalledTimes(2)
    online.mockReturnValue(true)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await act(async () => button('Load player')!.click())
    const cancelled = loadPlayback.mock.calls[2][2]
    await select(1, 'second view')
    expect(cancelled.aborted).toBe(true)
    await act(async () => complete(new Blob(['late'], { type: 'audio/mpeg' })))
    expect(create).toHaveBeenCalledTimes(2)
    expect(container.querySelector('audio, video')).toBeNull()
    await act(async () => button('Load player')!.click())
    await act(async () => button('Cancel player load')!.click())
    expect(loadPlayback.mock.calls[3][2].aborted).toBe(true)
    expect(button('Load player')).not.toBeUndefined()
  } finally {
    pause.mockRestore()
    reset.mockRestore()
    online.mockRestore()
  }
})

it('disposes playback on pagehide and ignores a late result after a persisted restore', async () => {
  const responses: ((blob: Blob) => void)[] = []
  const load = vi.fn<(id: number, attachment: string, signal: AbortSignal) => Promise<Blob>>(
    () => new Promise<Blob>((resolve) => responses.push(resolve)),
  )
  const blob = new Blob(['fixture'], { type: 'video/mp4' })
  const create = vi.fn(() => 'blob:restored-fixture')
  const revoke = vi.fn()
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    },
  )
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const reset = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  try {
    await act(async () => {
      root.render(
        <ArticlePlayback id={1} attachment="https://example.com/fixture.mp4" load={load} />,
      )
    })
    const click = () => act(async () => container.querySelector('button')!.click())
    const navigate = (type: 'pagehide' | 'pageshow') =>
      act(async () => {
        window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }))
      })
    await click()
    expect(container.textContent).toContain('Cancel player load')
    await navigate('pagehide')
    expect(load.mock.calls[0][2].aborted).toBe(true)
    await navigate('pageshow')
    expect(container.textContent).toBe('Load player')
    expect(load).toHaveBeenCalledTimes(1)

    await click()
    await act(async () => responses[0](blob))
    expect(create).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Cancel player load')
    expect(container.querySelector('video')).toBeNull()
    await act(async () => responses[1](blob))
    const video = container.querySelector('video')!
    expect(video.getAttribute('src')).toBe('blob:restored-fixture')

    await navigate('pagehide')
    expect(pause).toHaveBeenCalledTimes(1)
    expect(reset).toHaveBeenCalledTimes(1)
    expect(video.getAttribute('src')).toBeNull()
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:restored-fixture')
    await navigate('pageshow')
    expect(container.querySelector('video')).toBeNull()
    expect(container.textContent).toBe('Load player')
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    reset.mockRestore()
    pause.mockRestore()
  }
})
