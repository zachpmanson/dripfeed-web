import { Tabs } from '@base-ui/react/tabs'
import { Select } from '../ui/Select'
import { useEffect, useId, useRef, useState } from 'react'
import { BaseDialog as Dialog } from '../ui/BaseDialog'
import { IconX } from '@tabler/icons-react'
import type { NewsFolder } from '../../api/types'
import { createFeed, createFolder } from '../../api/native'
import { apiErrorMessage } from '../../api/client'
import type { RunMutation } from '../../store'

interface Props {
  folders: NewsFolder[]
  mutate: RunMutation
  initialFolderId?: number | null
  onClose: () => void
  onCreated: (kind: 'feed' | 'folder') => void
}

type Tab = 'feed' | 'folder'

/**
 * "+" modal in the header: add a new feed (URL + optional folder) or create
 * a new folder. Both POST to the native API; onCreated triggers a meta
 * refresh so the sidebar picks up the new item.
 */
export function AddModal({ folders, mutate, initialFolderId = null, onClose, onCreated }: Props) {
  const titleId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState<Tab>('feed')
  const [url, setUrl] = useState('')
  const [folderId, setFolderId] = useState<number | null>(initialFolderId)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [tab])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      if (tab === 'feed') {
        if (!url.trim()) throw new Error('Enter a feed URL')
        await mutate(() => createFeed(url.trim(), folderId))
        setDone('Feed added.')
        onCreated('feed')
      } else {
        if (!name.trim()) throw new Error('Enter a folder name')
        await mutate(() => createFolder(name.trim()))
        setDone('Folder created.')
        onCreated('folder')
      }
      setUrl('')
      setName('')
    } catch (err) {
      setError(apiErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      restoreFocusTo={
        initialFolderId === null ? undefined : `[data-folder-id="${initialFolderId}"]`
      }
      restoreFocusFallback={initialFolderId === null ? undefined : '[data-feed-focus-fallback]'}
      className="fixed left-1/2 top-1/2 z-[1001] w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-[10px] border border-app-border bg-app-panel p-5"
    >
      <div className="mb-3 flex items-center justify-between uppercase tracking-[0.06em]">
        <span id={titleId} className="text-app-muted">
          Add
        </span>
        <button
          className="inline-flex items-center justify-center rounded p-1 text-app-muted hover:bg-app-border hover:text-app-text"
          onClick={onClose}
          aria-label="close"
        >
          <IconX className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <Tabs.Root
        value={tab}
        onValueChange={(next) => {
          if (busy || (next !== 'feed' && next !== 'folder')) return
          setTab(next)
        }}
      >
        <Tabs.List
          aria-label="Add kind"
          className="mb-4 flex overflow-hidden rounded-md border border-app-border"
        >
          {(['feed', 'folder'] as const).map((kind) => (
            <Tabs.Tab
              key={kind}
              value={kind}
              disabled={busy}
              className="rounded-none border-0 bg-transparent px-2.5 py-1.5 text-sm text-app-muted data-[active]:bg-app-accent data-[active]:font-semibold data-[active]:text-app-on-accent"
            >
              {kind === 'feed' ? 'Feed' : 'Folder'}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value={tab}>
          <form onSubmit={submit} className="flex flex-col gap-3">
            {tab === 'feed' ? (
              <>
                <label className="field">
                  URL
                  <input
                    ref={inputRef}
                    data-dialog-autofocus
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://example.com/feed.xml"
                    disabled={busy}
                  />
                </label>
                <label className="field">
                  Folder
                  <Select
                    label="Destination folder"
                    value={folderId ?? 0}
                    onChange={(next) => {
                      if (!busy) setFolderId(next || null)
                    }}
                    disabled={busy}
                    options={[
                      { value: 0, label: 'No folder' },
                      ...folders.map((folder) => ({ value: folder.id, label: folder.name })),
                    ]}
                  />
                </label>
              </>
            ) : (
              <label className="field">
                Name
                <input
                  ref={inputRef}
                  data-dialog-autofocus
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="My folder"
                  disabled={busy}
                />
              </label>
            )}
            {error && <div className="error">{error}</div>}
            {done && <div className="ok">{done}</div>}
            <button
              className="cursor-pointer rounded-md border-0 bg-app-accent p-2.5 font-semibold text-app-on-accent disabled:cursor-default disabled:opacity-60"
              type="submit"
              disabled={busy}
            >
              {busy ? 'Adding…' : tab === 'feed' ? 'Add feed' : 'Create folder'}
            </button>
          </form>
        </Tabs.Panel>
      </Tabs.Root>
    </Dialog>
  )
}
