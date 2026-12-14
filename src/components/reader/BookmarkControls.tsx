import { useState, type RefObject } from 'react'
import { apiErrorMessage } from '../../api/client'

export default function BookmarkControls({
  frame,
  ready,
  percent,
  save,
}: {
  frame: RefObject<HTMLIFrameElement | null>
  ready: boolean
  percent?: number
  save?: (position: number) => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function setBookmark() {
    const page = frame.current?.contentDocument?.scrollingElement
    if (!save || !page?.clientHeight || !ready || saving) return
    // Match Android: floor the fraction of available scroll, and count a
    // fully visible article as complete. Clamp elastic overscroll on mobile.
    const range = page.scrollHeight - page.clientHeight
    const position =
      range <= 0 ? 100 : Math.floor(Math.min(100, Math.max(0, (100 * page.scrollTop) / range)))
    setSaving(true)
    setError('')
    try {
      await save(position)
    } catch (reason) {
      setError(apiErrorMessage(reason))
    } finally {
      setSaving(false)
    }
  }

  function returnToBookmark() {
    const page = frame.current?.contentDocument?.scrollingElement
    if (!page || percent === undefined) return
    page.scrollTop = Math.ceil(((page.scrollHeight - page.clientHeight) * percent) / 100)
  }

  const button =
    'min-h-8 rounded border border-app-border bg-transparent px-2 hover:bg-app-border disabled:opacity-55 disabled:hover:bg-transparent'
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
      <button
        type="button"
        className={button}
        disabled={!ready || !save || saving}
        onClick={setBookmark}
      >
        {saving ? 'Saving…' : 'Set Bookmark'}
      </button>
      <button
        type="button"
        className={button}
        disabled={!ready || percent === undefined || saving}
        onClick={returnToBookmark}
      >
        Return to Bookmark{percent !== undefined && ` (${percent}%)`}
      </button>
      {error && (
        <span role="alert" className="text-app-danger">
          Bookmark not saved. {error}
        </span>
      )}
    </div>
  )
}
