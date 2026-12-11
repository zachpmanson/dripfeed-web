// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import * as api from '../../api/native'
import type { RunMutation } from '../../store'
import { SettingsModal } from './SettingsModal'

let root: Root
let container: HTMLDivElement
const noop = () => {}
const result = {
  feeds_added: 3,
  folders_added: 1,
  duplicate_feeds: 2,
  invalid_feeds: 1,
  unsupported_outlines: 0,
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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

function show(mutate?: RunMutation, onClose = noop) {
  return root.render(
    <SettingsModal
      feeds={[]}
      folders={[]}
      mutate={mutate}
      uiTheme="system"
      articleCssMode="default"
      articleCss=""
      showFavicons={false}
      singleClickRead={false}
      dimBoilerplate={false}
      onUiTheme={noop}
      onArticleCssMode={noop}
      onArticleCss={noop}
      onShowFavicons={noop}
      onSingleClickRead={noop}
      onDimBoilerplate={noop}
      onClose={onClose}
    />,
  )
}

const input = () => document.querySelector<HTMLInputElement>('input[type="file"]')!
const pressImport = () => {
  input().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}
const file = () => new File(['<opml><body/></opml>'], 'fixture.opml')
const pick = (chosen: File) => {
  Object.defineProperty(input(), 'files', { value: [chosen], configurable: true })
  input().dispatchEvent(new Event('change', { bubbles: true }))
}

it('does not submit on file picking/cancel and announces counts after the mirror mutation', async () => {
  const upload = vi.spyOn(api, 'importOpml').mockResolvedValue(result)
  let synced = false
  const mutate = vi.fn<RunMutation>(async (write) => {
    await write()
    synced = true
  })
  await act(async () => show(mutate))
  const choose = Array.from(input().form!.querySelectorAll('button')).find(
    (button) => button.textContent === 'Choose OPML file',
  )!
  const [hintId, selectionId] = choose.getAttribute('aria-describedby')!.split(' ')
  const selection = document.getElementById(selectionId)!
  const submit = input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
  expect(document.getElementById(hintId)?.textContent).toContain('Remove secret tokens')
  expect(selection.textContent).toBe('No file selected')
  expect(submit.disabled).toBe(true)
  const browse = vi.spyOn(input(), 'click')
  await act(async () => choose.click())
  expect(browse).toHaveBeenCalledOnce()
  await act(async () => input().dispatchEvent(new Event('cancel', { bubbles: true })))
  expect(upload).not.toHaveBeenCalled()
  const chosen = file()
  await act(async () => pick(chosen))
  expect(selection.textContent).toBe(chosen.name)
  expect(submit.disabled).toBe(false)
  expect(upload).not.toHaveBeenCalled()
  await act(async () => {
    pressImport()
    pressImport()
  })
  expect(upload).toHaveBeenCalledExactlyOnceWith(chosen)
  expect(synced).toBe(true)
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    'Import complete. Added 3 feeds and 1 folder. Skipped 2 duplicate feeds, 1 invalid feed, and 0 unsupported outlines.',
  )
})

it('displays a bounded-file error locally and a rejected-import error accessibly', async () => {
  const upload = vi.spyOn(api, 'importOpml').mockRejectedValue(new ApiError('Malformed OPML.', 400))
  const mutate: RunMutation = async (write) => {
    await write()
  }
  await act(async () => show(mutate))
  await act(async () => pick(new File([new Uint8Array((1 << 20) + 1)], 'large.opml')))
  expect(upload).not.toHaveBeenCalled()
  expect(input().form!.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
    true,
  )
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('at most 1 MiB')
  await act(async () => pick(file()))
  await act(async () => pressImport())
  expect(upload).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'Import failed. Malformed OPML.',
  )
})

it.each(['close', 'read-only'])('cancels a queued upload on %s', async (mode) => {
  const upload = vi.spyOn(api, 'importOpml').mockResolvedValue(result)
  let release!: () => void
  const queued = new Promise<void>((resolve) => {
    release = resolve
  })
  const mutate: RunMutation = async (write) => {
    await queued
    await write()
  }
  await act(async () => show(mutate, () => root.render(null)))
  await act(async () => pick(file()))
  await act(async () => pressImport())
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Importing OPML…')
  if (mode === 'close') {
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="close"]')!.click(),
    )
  } else {
    await act(async () => show())
    expect(document.querySelector('input[type="file"]')).toBeNull()
    expect(document.body.textContent).toContain('Connect to Dripfeed to import OPML.')
    expect(document.body.textContent).toContain('Export OPML')
  }
  await act(async () => release())
  expect(upload).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain('Import complete')
})

it('does not interrupt mirror refresh or show stale success after closing during an upload', async () => {
  let resolve!: (reply: typeof result) => void
  const response = new Promise<typeof result>((yes) => {
    resolve = yes
  })
  const upload = vi.spyOn(api, 'importOpml').mockReturnValue(response)
  const refresh = vi.fn()
  const mutate: RunMutation = async (write) => {
    await write()
    refresh()
  }
  await act(async () => show(mutate, () => root.render(null)))
  await act(async () => pick(file()))
  await act(async () => pressImport())
  expect(upload).toHaveBeenCalledOnce()
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="close"]')!.click(),
  )
  await act(async () => show(mutate))
  await act(async () => resolve(result))
  expect(refresh).toHaveBeenCalledOnce()
  expect(document.body.textContent).not.toContain('Import complete')
})
