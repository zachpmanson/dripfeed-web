import { IconRss } from '@tabler/icons-react'
import { useState } from 'react'
import { API_PREFIX } from '../../api/client'
import type { NewsFeed } from '../../api/types'

interface Props {
  feed: NewsFeed
  size?: number // px, default 16
}

/** Only a native, same-origin feed ID can address the generated icon route. */
export function FeedIcon({ feed, size = 16 }: Props) {
  const revision = feed.iconRevision ?? 0
  return (
    <FeedIconImage
      key={`${feed.id}:${revision}`}
      path={
        Number.isSafeInteger(feed.id) &&
        feed.id > 0 &&
        Number.isSafeInteger(revision) &&
        revision > 0
          ? `${API_PREFIX}/feeds/${feed.id}/icon`
          : ''
      }
      size={size}
    />
  )
}

function FeedIconImage({ path, size }: { path: string; size: number }) {
  const [failed, setFailed] = useState(false)
  if (!path || failed) {
    return (
      <span className="feed-icon fallback" aria-hidden="true" style={{ width: size, height: size }}>
        <IconRss size={size * 0.8} aria-hidden="true" />
      </span>
    )
  }
  return (
    <img
      className="feed-icon"
      src={path}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  )
}
