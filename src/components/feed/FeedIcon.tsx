import { IconRss } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { feedIconPath, fetchFeedIcon } from '../../api/native'
import type { NewsFeed } from '../../api/types'

interface Props {
  feed: NewsFeed
  size?: number // px, default 16
}

export function FeedIcon({ feed, size = 16 }: Props) {
  const path = feedIconPath(feed.id, feed.iconRevision)
  return <FeedIconImage key={path} path={path} size={size} />
}

function FeedIconImage({ path, size }: { path: string; size: number }) {
  const target = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState('')
  useEffect(() => {
    if (!path || !target.current) return
    const controller = new AbortController()
    let started = false
    let objectURL: string | undefined
    async function load() {
      try {
        const blob = await fetchFeedIcon(path, controller.signal)
        if (blob && !controller.signal.aborted) {
          objectURL = URL.createObjectURL(blob)
          setSrc(objectURL)
        }
      } catch {
        // Keep the RSS fallback on network errors or invalid responses.
      }
    }
    // A fetch lets us distinguish 503 from 404, but should remain lazy like an img.
    const observer = new IntersectionObserver(
      (entries) => {
        if (started || controller.signal.aborted || !entries.some((entry) => entry.isIntersecting))
          return
        started = true
        observer.disconnect()
        void load()
      },
      { rootMargin: '200px' },
    )
    observer.observe(target.current)
    return () => {
      observer.disconnect()
      controller.abort()
      if (objectURL) URL.revokeObjectURL(objectURL)
    }
  }, [path])

  if (!src) {
    return (
      <span
        ref={target}
        className="feed-icon fallback"
        aria-hidden="true"
        style={{ width: size, height: size }}
      >
        <IconRss size={size * 0.8} aria-hidden="true" />
      </span>
    )
  }
  return (
    <img
      className="feed-icon"
      src={src}
      alt=""
      width={size}
      height={size}
      decoding="async"
      onError={() => setSrc('')}
    />
  )
}
