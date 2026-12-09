// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeedContextMenu } from './FeedContextMenu'
import { deleteFeed, markFeedRead, moveFeed, renameFeed } from '../../api/native'
import { copyText } from '../../utils'
import type { NewsFeed } from '../../api/types'

vi.mock('../../api/native', () => ({
  deleteFeed: vi.fn(),
  markFeedRead: vi.fn(),
  moveFeed: vi.fn(),
  renameFeed: vi.fn(),
}))
vi.mock('../../utils', () => ({ copyText: vi.fn() }))
const feed = {
  id: 42,
  title: 'Example',
  unreadCount: 3,
  url: 'https://fixture.invalid/feed',
  link: 'https://fixture.invalid/',
} as NewsFeed
let root: Root, container: HTMLDivElement
let changed: ReturnType<typeof vi.fn<() => void>>
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  changed = vi.fn()
  await act(async () =>
    root.render(
      <FeedContextMenu
        feed={feed}
        menu={{
          folders: [{ id: 9, name: 'Nine' }],
          mutate: async (write) => {
            await write()
            changed()
          },
        }}
      >
        <button data-feed-id="42">Example</button>
      </FeedContextMenu>,
    ),
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})
const item = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (node) => node.textContent?.trim() === label,
  )!
const click = (node: HTMLElement) => act(async () => node.click())
const open = () =>
  act(async () =>
    document
      .querySelector('[data-feed-id]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }),
      ),
  )
const escape = () =>
  act(async () =>
    document
      .querySelector('[role="menu"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
  )
function pending() {
  let resolve!: () => void, reject!: (e: Error) => void
  const promise = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

it('marks the feed read once while busy and permits retry after a failed write', async () => {
  const write = pending()
  vi.mocked(markFeedRead).mockReturnValueOnce(write.promise).mockResolvedValue(undefined)
  await open()
  await click(item('Mark all as read'))
  await click(item('Mark all as read'))
  expect(markFeedRead).toHaveBeenCalledExactlyOnceWith(feed.id)
  await act(async () => write.reject(new Error('Read failed')))
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Read failed')
  expect(changed).not.toHaveBeenCalled()
  await click(item('Mark all as read'))
  expect(markFeedRead).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledOnce()
  expect(item('Mark all as read')).toBeUndefined()
})

it('preserves native rename validation, delete cancellation, API payloads and visible retry errors', async () => {
  const prompt = vi
    .spyOn(window, 'prompt')
    .mockReturnValueOnce(null)
    .mockReturnValueOnce(' ')
    .mockReturnValueOnce('Example')
    .mockReturnValue(' Renamed ')
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  await open()
  for (let i = 0; i < 3; i++) await click(item('Rename'))
  expect(renameFeed).not.toHaveBeenCalled()
  await click(item('Delete'))
  expect(deleteFeed).not.toHaveBeenCalled()
  vi.mocked(renameFeed)
    .mockRejectedValueOnce(new Error('Rename failed'))
    .mockResolvedValue(undefined as never)
  await click(item('Rename'))
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Rename failed')
  await click(item('Rename'))
  expect(renameFeed).toHaveBeenLastCalledWith(42, 'Renamed')
  expect(prompt).toHaveBeenCalledWith('Rename feed "Example":', 'Example')
  await open()
  confirm.mockReturnValue(true)
  vi.mocked(deleteFeed)
    .mockRejectedValueOnce(new Error('Delete failed'))
    .mockResolvedValue(undefined as never)
  await click(item('Delete'))
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Delete failed')
  await click(item('Delete'))
  expect(deleteFeed).toHaveBeenLastCalledWith(42)
})

it('moves numeric/null destinations through a managed submenu and retains failed move for retry', async () => {
  vi.mocked(moveFeed)
    .mockRejectedValueOnce(new Error('Move failed'))
    .mockResolvedValue(undefined as never)
  await open()
  await act(async () =>
    item('Move to folder…').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    ),
  )
  await click(item('Nine'))
  expect(moveFeed).toHaveBeenLastCalledWith(42, 9)
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Move failed')
  await click(item('No folder'))
  expect(moveFeed).toHaveBeenLastCalledWith(42, null)
  expect(changed).toHaveBeenCalledOnce()
})

it('old clipboard completions cannot dismiss or modify a newly reopened same-feed menu', async () => {
  const copy = pending()
  vi.mocked(copyText).mockReturnValue(copy.promise)
  await open()
  await click(item('Copy feed url'))
  await click(item('Copy feed url'))
  expect(copyText).toHaveBeenCalledExactlyOnceWith(feed.url)
  await escape()
  await open()
  await act(async () => copy.resolve())
  expect(item('Copy feed url')).toBeDefined()
  expect(item('Copied')).toBeUndefined()
})

it('uses decorative Tabler website and copy-acknowledgement icons without changing actions', async () => {
  vi.mocked(copyText).mockResolvedValue(undefined as never)
  const visit = vi.spyOn(window, 'open').mockReturnValue(null)
  await open()
  const website = item('Open website')
  expect(website.querySelector('svg.tabler-icon-external-link')?.getAttribute('aria-hidden')).toBe(
    'true',
  )
  await click(website)
  expect(visit).toHaveBeenCalledExactlyOnceWith(feed.link, '_blank', 'noopener')
  await open()
  await click(item('Copy feed url'))
  expect(copyText).toHaveBeenCalledExactlyOnceWith(feed.url)
  expect(item('Copied').querySelector('svg.tabler-icon-check')?.getAttribute('aria-hidden')).toBe(
    'true',
  )
})
