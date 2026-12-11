import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../../api/client'
import { importOpml } from '../../api/native'
import type { RunMutation } from '../../store'

const maxFileBytes = 1 << 20
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

export function OpmlImport({ mutate, isOpen }: { mutate: RunMutation; isOpen: () => boolean }) {
  const hintId = useId()
  const selectionId = useId()
  const input = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)
  const pending = useRef(false)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const owns = () => mounted.current && isOpen()
    if (!owns() || pending.current || !file || !input.current) return
    input.current.value = ''
    setFile(null)
    setError('')
    pending.current = true
    setBusy(true)
    setStatus('Importing OPML…')
    let sent = false
    try {
      let result: Awaited<ReturnType<typeof importOpml>> | undefined
      await mutate(async () => {
        // Closing Settings or losing write access cancels a queued upload,
        // but does not cancel or retry a POST that has already started.
        if (!owns()) return
        sent = true
        result = await importOpml(file)
      })
      if (!owns() || !result) return
      const { feeds_added, folders_added, duplicate_feeds, invalid_feeds, unsupported_outlines } =
        result
      setStatus(
        `Import complete. Added ${count(feeds_added, 'feed')} and ${count(folders_added, 'folder')}. ` +
          `Skipped ${count(duplicate_feeds, 'duplicate feed')}, ${count(invalid_feeds, 'invalid feed')}, ` +
          `and ${count(unsupported_outlines, 'unsupported outline')}.`,
      )
    } catch (reason) {
      if (!owns()) return
      setStatus('')
      setError(
        sent && reason instanceof ApiError && (reason.status === 400 || reason.status === 409)
          ? `Import failed. ${reason.message}`
          : sent
            ? 'Could not confirm the import. Refresh to check your subscriptions before retrying.'
            : 'Could not start import. Refresh and try again.',
      )
    } finally {
      pending.current = false
      if (owns()) setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col items-start gap-2">
      <p className="setting-label m-0">Import subscriptions</p>
      <p id={hintId} className="m-0 text-xs text-app-muted">
        Merges subscriptions and folders, including Basic Auth credentials embedded in HTTPS feed
        URLs. Remove secret tokens from URL paths and queries before importing. No articles or
        read/star state are imported. Maximum 1 MiB.
      </p>
      <input
        ref={input}
        type="file"
        accept=".opml,.xml,text/x-opml,text/xml,application/xml"
        hidden
        disabled={busy}
        onChange={(event) => {
          const chosen = event.currentTarget.files?.[0]
          if (!chosen) return
          setStatus('')
          if (chosen.size === 0 || chosen.size > maxFileBytes) {
            event.currentTarget.value = ''
            setFile(null)
            setError('Choose a non-empty OPML file of at most 1 MiB.')
            return
          }
          setError('')
          setFile(chosen)
        }}
      />
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          className="min-h-9 shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          aria-describedby={`${hintId} ${selectionId}`}
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          Choose OPML file
        </button>
        <span
          id={selectionId}
          aria-live="polite"
          className="min-w-0 text-sm break-all text-app-muted"
        >
          {file?.name ?? 'No file selected'}
        </span>
      </div>
      <button
        type="submit"
        className="min-h-9 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={busy || !file}
      >
        Import OPML
      </button>
      <div role="status" className="text-sm">
        {status}
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
    </form>
  )
}
