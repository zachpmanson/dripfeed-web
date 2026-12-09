import { useEffect, useRef, useState } from 'react'
import type { ObserveThumbnail } from './useNewspaperThumbnails'

export default function NewspaperThumbnail({
  id,
  observe,
}: {
  id: number
  observe: ObserveThumbnail
}) {
  const sentinel = useRef<HTMLDivElement>(null)
  const [src, setSrc] = useState('')
  useEffect(() => {
    if (!sentinel.current) return
    let url: string | undefined
    const stop = observe(sentinel.current, id, (blob) => {
      if (url) return
      url = URL.createObjectURL(blob)
      setSrc(url)
    })
    return () => {
      stop()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id, observe])
  return (
    <div ref={sentinel} className="min-h-px">
      {src && (
        <img
          className="mt-3 aspect-video w-full max-w-64 rounded-sm object-cover"
          alt=""
          src={src}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setSrc('')}
        />
      )}
    </div>
  )
}
