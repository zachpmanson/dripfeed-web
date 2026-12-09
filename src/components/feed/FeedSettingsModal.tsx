import { useId, useState, type FormEvent } from 'react'
import { apiErrorMessage } from '../../api/client'
import { setFeedFulltext } from '../../api/native'
import type { NewsFeed } from '../../api/types'
import type { RunMutation } from '../../store'
import { BaseDialog } from '../ui/BaseDialog'

export function FeedSettingsModal({
  feed,
  mutate,
  onClose,
}: {
  feed: NewsFeed
  mutate: RunMutation
  onClose: () => void
}) {
  const title = useId()
  const help = useId()
  const [enabled, setEnabled] = useState(feed.fullTextEnabled === true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (enabled === (feed.fullTextEnabled === true)) {
      onClose()
      return
    }
    setBusy(true)
    setError('')
    try {
      await mutate(() => setFeedFulltext(feed.id, enabled))
      onClose()
    } catch (e) {
      setError(apiErrorMessage(e))
      setBusy(false)
    }
  }

  return (
    <BaseDialog
      labelledBy={title}
      onClose={onClose}
      restoreFocusTo={`[data-feed-id="${feed.id}"]`}
      restoreFocusFallback="[data-feed-focus-fallback]"
      className="fixed left-1/2 top-1/2 z-[1001] w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-app-border bg-app-panel p-5"
    >
      <h2 id={title} className="mb-2 text-base">
        Feed settings
      </h2>
      <p className="mb-3 text-sm text-app-muted [overflow-wrap:anywhere]">{feed.title}</p>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            data-dialog-autofocus
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
            aria-describedby={help}
          />
          Try full articles when opened
        </label>
        <p id={help} className="text-sm text-app-muted">
          Dripfeed requests the publisher’s page when you open an article, not while checking the
          feed. The feed excerpt is still available.
        </p>
        {error && (
          <p role="alert" className="text-sm text-app-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-9 rounded border border-app-border px-3"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="min-h-9 rounded bg-app-accent px-3 font-semibold text-app-on-accent disabled:opacity-60"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </BaseDialog>
  )
}
