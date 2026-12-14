import {
  IconStar,
  IconStarFilled,
  IconCircleFilled,
  IconCircle,
  IconFileText,
} from '@tabler/icons-react'
import { useEffect, useRef, type ReactNode } from 'react'
import type { NewsItem } from '../../api/types'
import type { ReaderActions } from '../../hooks'
import { titleFor } from '../../utils'
import { IconButton } from '../ui/IconButton'
import { Spinner } from '../ui/Spinner'

export default function ReaderHeader({
  item,
  focusTitle = false,
  actions,
  readOnly = false,
  fulltextAction,
  bookmarkControls,
}: {
  item: NewsItem
  focusTitle?: boolean
  actions: ReaderActions
  readOnly?: boolean
  bookmarkControls?: ReactNode
  fulltextAction?: { label: string; pending: boolean; toggle: () => void }
}) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (focusTitle) titleRef.current?.focus({ preventScroll: true })
  }, [focusTitle, item.id])

  return (
    <div className="m-0 flex flex-wrap items-start gap-x-3 gap-y-1">
      <h2
        ref={titleRef}
        tabIndex={-1}
        className="m-0 min-w-0 flex-[1_1_9rem] font-['Paper_Serif',Georgia,serif] text-[1.15rem] leading-[1.3] font-normal [overflow-wrap:anywhere]"
      >
        {item.url ? (
          <a
            className="text-app-text no-underline hover:underline"
            href={item.url}
            target="_blank"
            rel="noreferrer"
          >
            {titleFor(item)}
          </a>
        ) : (
          titleFor(item)
        )}
      </h2>
      <div className="ml-auto flex max-w-full flex-wrap justify-end gap-[0.4rem]">
        <IconButton
          variant="bare"
          disabled={readOnly}
          title={item.starred ? 'Unstar' : 'Star'}
          onClick={() => actions.setStar(item, !item.starred)}
          className="text-[1.05rem] leading-none"
        >
          {item.starred ? (
            <IconStarFilled className="btn-icon" aria-hidden="true" />
          ) : (
            <IconStar className="btn-icon" aria-hidden="true" />
          )}
        </IconButton>
        {fulltextAction && (
          <IconButton
            variant="bare"
            title={fulltextAction.label}
            disabled={fulltextAction.pending}
            onClick={fulltextAction.toggle}
            className="text-[1.05rem] leading-none"
          >
            {fulltextAction.pending ? (
              <Spinner />
            ) : (
              <IconFileText className="btn-icon" aria-hidden="true" />
            )}
          </IconButton>
        )}
        {bookmarkControls}
        <IconButton
          variant="bare"
          disabled={readOnly}
          title={item.unread ? 'Mark read' : 'Mark unread'}
          onClick={() => actions.setRead(item, !item.unread)}
          className="text-[1.05rem] leading-none"
        >
          {item.unread ? (
            <IconCircleFilled className="btn-icon" aria-hidden="true" />
          ) : (
            <IconCircle className="btn-icon" aria-hidden="true" />
          )}
        </IconButton>
      </div>
    </div>
  )
}
