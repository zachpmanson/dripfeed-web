import { Tabs } from '@base-ui/react/tabs'
import { Select } from '../ui/Select'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { BaseDialog as Dialog } from '../ui/BaseDialog'
import { IconX } from '@tabler/icons-react'
import type { NewsFolder } from '../../api/types'
import { createFeed, createFolder, type FeedCredentials } from '../../api/native'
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
 * "+" modal in the header: add a new feed or create
 * a new folder. Both POST to the native API; onCreated triggers a meta
 * refresh so the sidebar picks up the new item.
 */
export function AddModal({ folders, mutate, initialFolderId = null, onClose, onCreated }: Props) {
  const titleId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState<Tab>('feed')
  const [url, setUrl] = useState('')
  const [credentials, setCredentials] = useState<FeedCredentials | null>(null)
  const credentialsHintId = useId()
  const [folderId, setFolderId] = useState<number | null>(initialFolderId)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const open = useRef(false)

  useLayoutEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  useEffect(() => {
    inputRef.current?.focus()
  }, [tab])

  const close = () => {
    if (!open.current) return
    open.current = false
    setCredentials(null)
    onClose()
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy || !open.current) return
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      let write: () => Promise<unknown>
      if (tab === 'feed') {
        const feedUrl = url.trim()
        if (!feedUrl) throw new Error('Enter a feed URL')
        if (credentials && new URL(feedUrl).protocol !== 'https:') {
          throw new Error('Feed credentials require an HTTPS URL')
        }
        write = credentials
          ? () => createFeed(feedUrl, folderId, credentials)
          : () => createFeed(feedUrl, folderId)
      } else {
        const folderName = name.trim()
        if (!folderName) throw new Error('Enter a folder name')
        write = () => createFolder(folderName)
      }
      await mutate(async () => {
        // The mutation may have waited in the queue. Dismissal cancels a
        // write before its POST starts, not one already sent to the server.
        if (open.current) await write()
      })
      if (!open.current) return
      setCredentials(null)
      setDone(tab === 'feed' ? 'Feed added.' : 'Folder created.')
      setUrl('')
      setName('')
      onCreated(tab)
    } catch (err) {
      if (open.current) setError(apiErrorMessage(err))
    } finally {
      if (open.current) setBusy(false)
    }
  }

  return (
    <Dialog
      labelledBy={titleId}
      onClose={close}
      restoreFocusTo={
        initialFolderId === null ? undefined : `[data-folder-id="${initialFolderId}"]`
      }
      restoreFocusFallback={initialFolderId === null ? undefined : '[data-feed-focus-fallback]'}
      className="fixed left-1/2 top-1/2 z-[1001] w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-[10px] border border-app-border bg-app-panel p-5"
    >
      <div className="mb-3 flex items-center justify-between uppercase tracking-[0.06em]">
        <span id={titleId} className="text-app-muted">
          Add
        </span>
        <button
          className="inline-flex items-center justify-center rounded p-1 text-app-muted hover:bg-app-border hover:text-app-text"
          onClick={close}
          aria-label="close"
        >
          <IconX className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <Tabs.Root
        value={tab}
        onValueChange={(next) => {
          if (busy || (next !== 'feed' && next !== 'folder')) return
          if (next !== tab) setCredentials(null)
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
          <form onSubmit={submit} autoComplete="off" className="flex flex-col gap-3">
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
                <label className="flex min-h-8 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={credentials !== null}
                    onChange={(e) =>
                      setCredentials(e.target.checked ? { username: '', password: '' } : null)
                    }
                    disabled={busy}
                  />
                  Feed requires HTTP Basic authentication
                </label>
                {credentials && (
                  <fieldset className="flex min-w-0 flex-col gap-2" disabled={busy}>
                    <legend className="sr-only">Feed credentials</legend>
                    <p id={credentialsHintId} className="text-sm text-app-muted">
                      For HTTPS feeds only. Use the feed’s credentials, not your Dripfeed sign-in.
                      The password may be blank.
                    </p>
                    <label className="field">
                      Feed username
                      <input
                        type="text"
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        required
                        maxLength={256}
                        aria-describedby={credentialsHintId}
                        value={credentials.username}
                        onChange={(e) =>
                          setCredentials({ ...credentials, username: e.target.value })
                        }
                      />
                    </label>
                    <label className="field">
                      Feed password
                      <input
                        type="password"
                        autoComplete="off"
                        maxLength={1024}
                        aria-describedby={credentialsHintId}
                        value={credentials.password}
                        onChange={(e) =>
                          setCredentials({ ...credentials, password: e.target.value })
                        }
                      />
                    </label>
                  </fieldset>
                )}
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
