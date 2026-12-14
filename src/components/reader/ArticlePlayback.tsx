import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useReaderNotice } from './useReaderNotice'

export type LoadPlayback = (
  id: number,
  attachment: string,
  signal: AbortSignal,
) => Promise<Blob | null>
type Asset = { url: string; video: boolean }
const unavailable = 'Playback unavailable. Try again shortly or open the attachment separately.'

/** Mounted only while this reader, attachment, view and connection own playback. */
export function ArticlePlayback({
  id,
  attachment,
  load,
}: {
  id: number
  attachment: string
  load: LoadPlayback
}) {
  const active = useRef<AbortController | null>(null)
  const objectURL = useRef<string | null>(null)
  const media = useRef<HTMLMediaElement | null>(null)
  const [asset, setAsset] = useState<Asset | null>(null)
  const [pending, setPending] = useState(false)
  const [status, setStatus] = useState('')
  useReaderNotice(status)

  const dispose = useCallback(() => {
    active.current?.abort()
    active.current = null
    const url = objectURL.current
    objectURL.current = null
    if (url) {
      if (media.current) {
        media.current.pause()
        media.current.removeAttribute('src')
        media.current.load()
      }
      URL.revokeObjectURL(url)
    }
  }, [])
  const clear = useCallback(
    (message = '') => {
      dispose()
      setAsset(null)
      setPending(false)
      setStatus(message)
    },
    [dispose],
  )

  useLayoutEffect(() => {
    // A bfcached document stays mounted: dispose and commit idle UI before it freezes.
    const pagehide = () => flushSync(() => clear())
    window.addEventListener('pagehide', pagehide)
    return () => {
      window.removeEventListener('pagehide', pagehide)
      // Layout cleanup also runs at ownership change, before another view paints.
      dispose()
    }
  }, [clear, dispose])

  async function show() {
    if (active.current || objectURL.current || !navigator.onLine) return
    const controller = new AbortController()
    active.current = controller
    setStatus('')
    setPending(true)
    try {
      const blob = await load(id, attachment, controller.signal)
      if (controller.signal.aborted || !navigator.onLine || !blob) return
      const url = URL.createObjectURL(blob)
      objectURL.current = url
      setAsset({ url, video: blob.type === 'video/mp4' })
    } catch {
      if (!controller.signal.aborted) setStatus(unavailable)
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(false)
      }
    }
  }

  const bind = useCallback((element: HTMLMediaElement | null) => {
    media.current = element
  }, [])
  const mediaError = () => {
    if (asset && objectURL.current === asset.url) clear(unavailable)
  }

  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
      <button
        type="button"
        className="min-h-8 rounded border border-app-border px-2 text-app-accent focus-visible:outline-app-accent"
        onClick={() => (pending || asset ? clear() : void show())}
      >
        {pending ? 'Cancel player load' : asset ? 'Hide player' : 'Load player'}
      </button>
      {pending && (
        <span role="status" className="text-app-muted">
          Loading attachment…
        </span>
      )}
      {asset &&
        (asset.video ? (
          <video
            ref={bind}
            controls
            playsInline
            preload="metadata"
            src={asset.url}
            aria-label="Article video attachment"
            onError={mediaError}
            className="max-h-[50vh] max-w-full"
          />
        ) : (
          <audio
            ref={bind}
            controls
            preload="metadata"
            src={asset.url}
            aria-label="Article audio attachment"
            onError={mediaError}
            className="max-w-full"
          />
        ))}
    </div>
  )
}
