import { useEffect, useRef, useState } from 'react'
import type { ObserveThumbnail } from './useNewspaperThumbnails'
import type { NewspaperRole } from './newspaperPresentation'

export default function NewspaperThumbnail({
  id,
  role,
  observe,
}: {
  id: number
  role: NewspaperRole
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
        <div
          className={`my-5 overflow-hidden bg-app-bg ${role === 'image' ? 'aspect-[1.5]' : 'aspect-[2.28]'} ${role === 'lead' ? 'max-h-80' : ''}`}
        >
          <img
            className="h-full w-full object-cover"
            alt=""
            src={src}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setSrc('')}
          />
        </div>
      )}
    </div>
  )
}
