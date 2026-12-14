import { IconBookmark, IconBookmarkFilled, IconBookmarkPlus } from '@tabler/icons-react'
import { useState, type RefObject } from 'react'
import { apiErrorMessage } from '../../api/client'
import { IconButton } from '../ui/IconButton'
import { Spinner } from '../ui/Spinner'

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

  return (
    <>
      <IconButton
        variant="bare"
        title={saving ? 'Saving Bookmark…' : 'Set Bookmark'}
        disabled={!ready || !save || saving}
        onClick={setBookmark}
      >
        {saving ? <Spinner /> : <IconBookmarkPlus className="btn-icon" aria-hidden="true" />}
      </IconButton>
      <IconButton
        variant="bare"
        title={percent === undefined ? 'Return to Bookmark' : `Return to Bookmark (${percent}%)`}
        disabled={!ready || percent === undefined || saving}
        onClick={returnToBookmark}
      >
        {percent === undefined ? (
          <IconBookmark className="btn-icon" aria-hidden="true" />
        ) : (
          <IconBookmarkFilled className="btn-icon" aria-hidden="true" />
        )}
      </IconButton>
      {error && (
        <span role="alert" className="order-last basis-full text-right text-xs text-app-danger">
          Bookmark not saved. {error}
        </span>
      )}
    </>
  )
}
