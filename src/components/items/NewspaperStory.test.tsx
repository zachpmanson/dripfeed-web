// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NewsItem } from '../../api/types'
import NewspaperStory from './NewspaperStory'
import type { NewspaperRole } from './newspaperPresentation'

let root: Root, container: HTMLDivElement
beforeEach(() => {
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

const item = {
  id: 1,
  feedId: 1,
  title: 'Headline',
  body: '<p>Excerpt</p>',
  url: 'https://fixture.invalid/story',
  unread: false,
  starred: false,
  rtl: true,
} as NewsItem

const render = async (story = item, role: NewspaperRole = 'lead') => {
  const onSelect = vi.fn(),
    onRead = vi.fn(),
    onStar = vi.fn()
  await act(async () =>
    root.render(
      <ul>
        <NewspaperStory
          item={story}
          role={role}
          feedTitle={() => 'Feed'}
          singleClickRead
          onSelect={onSelect}
          onRead={onRead}
          onStar={onStar}
        />
      </ul>,
    ),
  )
  return { onSelect, onRead, onStar }
}

it('retains RTL and read/unread color wiring on a focusable headline', async () => {
  const { onSelect, onRead } = await render()
  const headline = container.querySelector<HTMLButtonElement>('[data-story-id]')!
  expect(headline.tagName).toBe('BUTTON')
  expect(headline.tabIndex).toBe(0)
  expect(headline.classList.contains('text-inherit')).toBe(true)
  expect(headline.closest('h2')?.classList.contains('text-app-muted')).toBe(true)
  expect(headline.closest('article')?.getAttribute('dir')).toBe('rtl')
  await act(async () => headline.focus())
  expect(document.activeElement).toBe(headline)
  // jsdom click checks wiring only; native Enter/Space activation is browser-owned.
  await act(async () => headline.click())
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(item.id)
  expect(onRead).not.toHaveBeenCalled()
  await render({ ...item, unread: true, rtl: false })
  expect(headline.closest('h2')?.classList.contains('text-app-text')).toBe(true)
  expect(headline.closest('article')?.getAttribute('dir')).toBe('auto')
})

it('places story actions beside feed metadata above the headline, without footer duplicates', async () => {
  await render({ ...item, pubDate: 1000, unread: true }, 'lead')
  const article = container.querySelector('article')!
  const header = article.firstElementChild!
  expect(header.tagName).toBe('HEADER')
  expect(header.getAttribute('dir')).toBe('ltr')
  const metadata = header.firstElementChild!
  expect(metadata.getAttribute('dir')).toBe('auto')
  expect(metadata.textContent).toContain('Feed')
  expect(metadata.querySelector('time')).not.toBeNull()
  const actions = header.lastElementChild!
  expect(actions.querySelectorAll('button')).toHaveLength(2)
  expect(actions.querySelector('[aria-label="Star: Headline"]')).not.toBeNull()
  expect(actions.querySelector('[aria-label="Mark read: Headline"]')).not.toBeNull()
  expect(article.children.item(1)?.tagName).toBe('H2')
  expect(article.querySelectorAll('button')).toHaveLength(3)
})

it.each(['lead', 'feature', 'image', 'brief'] as const)(
  'renders synced text without turning it into markup or a publisher request in %s tiles',
  async (role) => {
    const excerpt = 'Safe literal <img src="https://never.invalid/pixel"> text'
    const { onSelect } = await render({ ...item, body: '', excerpt }, role)
    expect(container.querySelector('img, video, audio, iframe, a[href], [src]')).toBeNull()
    expect(container.querySelector('.newspaper-excerpt')?.textContent).toBe(excerpt)
    expect(onSelect).not.toHaveBeenCalled()
  },
)

it('omits the excerpt for legacy records even when the reader body is cached', async () => {
  await render({ ...item, contentLoaded: true })
  expect(container.querySelector('.newspaper-excerpt')).toBeNull()
  expect(container.textContent).not.toContain('Excerpt')
})

it('renders a longer excerpt for feature and lead stories without truncating the headline', async () => {
  const story = { ...item, title: 'A complete headline', excerpt: 'word '.repeat(150).trim() }
  const excerptLength = () => container.querySelector('p')!.textContent!.length
  await render(story, 'brief')
  const briefLength = excerptLength()
  expect(briefLength).toBeLessThanOrEqual(161)
  await render(story, 'feature')
  const featureLength = excerptLength()
  expect(featureLength).toBeGreaterThan(briefLength)
  expect(container.querySelector('[data-story-id]')!.textContent).toBe(story.title)
  await render(story, 'lead')
  expect(excerptLength()).toBeGreaterThan(featureLength)
})

it('keeps Star and read toggles labelled and wired to the current story', async () => {
  const initial = await render()
  const star = container.querySelector<HTMLButtonElement>('[aria-label="Star: Headline"]')!
  expect(star.textContent).toBe('')
  const read = container.querySelector<HTMLButtonElement>('[aria-label="Mark unread: Headline"]')!
  expect(read.textContent).toBe('')
  expect(read.hasAttribute('aria-pressed')).toBe(false)
  expect(read.querySelector('svg.tabler-icon-circle')?.getAttribute('aria-hidden')).toBe('true')
  expect(star.querySelector('svg.tabler-icon-star')?.getAttribute('aria-hidden')).toBe('true')
  expect(star.getAttribute('aria-pressed')).toBe('false')
  await act(async () => star.click())
  expect(initial.onStar).toHaveBeenCalledExactlyOnceWith(item)
  await act(async () => read.click())
  expect(initial.onRead).toHaveBeenCalledExactlyOnceWith(item)
  const changed = { ...item, starred: true, unread: true }
  const { onStar, onRead } = await render(changed)
  const unstar = container.querySelector<HTMLButtonElement>('[aria-label="Unstar: Headline"]')!
  expect(unstar.textContent).toBe('')
  expect(unstar.getAttribute('aria-pressed')).toBe('true')
  expect(unstar.querySelector('svg.tabler-icon-star-filled')?.getAttribute('aria-hidden')).toBe(
    'true',
  )
  expect(unstar.querySelector('svg.tabler-icon-star')).toBeNull()
  await act(async () => unstar.click())
  expect(onStar).toHaveBeenCalledExactlyOnceWith(changed)
  const unread = container.querySelector<HTMLButtonElement>('[aria-label="Mark read: Headline"]')!
  expect(unread.querySelector('svg.tabler-icon-circle-filled')?.getAttribute('aria-hidden')).toBe(
    'true',
  )
  expect(unread.querySelector('svg.tabler-icon-circle')).toBeNull()
  expect(unread.textContent).toBe('')
  await act(async () => unread.click())
  expect(onRead).toHaveBeenCalledExactlyOnceWith(changed)
})

it.each(['Star', 'Mark unread'])(
  'keeps the full long-title %s label in its shared tooltip',
  async (action) => {
    const title = 'A long headline '.repeat(30).trim()
    await render({ ...item, title })
    const label = `${action}: ${title}`
    const button = [...container.querySelectorAll('button')].find(
      (node) => node.getAttribute('aria-label') === label,
    )!
    expect(button.textContent).toBe('')
    expect(button.title).toBe('')
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      button.focus()
    })
    await act(async () => {
      await vi.waitFor(() => {
        const tooltip = document.getElementById(button.getAttribute('aria-describedby')!)
        expect(tooltip?.getAttribute('role')).toBe('tooltip')
        expect(tooltip?.textContent).toBe(label)
      })
    })
  },
)
