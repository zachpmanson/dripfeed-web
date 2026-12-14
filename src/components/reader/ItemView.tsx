import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useFulltext, type LoadFulltext } from './useFulltext'
import { useReaderNotice } from './useReaderNotice'
import { useArticleImages, type LoadImages } from './useArticleImages'
import { articleLink } from '../../articleHtml'
import { ApiError, apiErrorMessage } from '../../api/client'
import { Spinner } from '../ui/Spinner'
import { dimRepeatedChunks } from '../../boilerplate'
import type { NewsItem } from '../../api/types'
import type { ReaderActions } from '../../hooks'
import { sanitizeArticleCss } from '../../theme'
import ReaderHeader from './ReaderHeader'
import BookmarkControls from './BookmarkControls'
import { ArticlePlayback, type LoadPlayback } from './ArticlePlayback'
import type { ArticleCssMode } from '../../theme'

interface Props {
  item: NewsItem | null
  focusTitle?: boolean
  readOnly?: boolean
  articleId?: number | null
  loadArticle?: (id: number) => Promise<void>
  loadFulltext?: LoadFulltext
  loadImages?: LoadImages
  loadPlayback?: LoadPlayback
  playbackOwner?: string
  autoExtract?: boolean
  onUnavailableReturn?: () => void
  feedTitle: (feedId: number) => string
  actions: ReaderActions
  articleCssMode: ArticleCssMode
  articleCss: string
  dimBoilerplate: boolean
  recentBodies: string[]
  /** Called when the reader header's feed name is clicked — switch the
   *  item list to that feed. */
  onFeedClick: (feedId: number) => void
}

function subscribeConnection(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

const networkOnline = () => navigator.onLine

export function ItemView({
  item,
  focusTitle,
  readOnly = false,
  feedTitle,
  actions,
  articleCssMode,
  articleCss,
  dimBoilerplate,
  recentBodies,
  onFeedClick,
  articleId,
  loadArticle,
  loadFulltext,
  loadImages,
  loadPlayback,
  playbackOwner,
  autoExtract = false,
  onUnavailableReturn,
}: Props) {
  const [detailError, setDetailError] = useState<{ message: string; unavailable: boolean } | null>(
    null,
  )
  const [retry, setRetry] = useState(0)
  const hasContent = item?.contentLoaded === true
  const hasDetail = hasContent && item.bookmarks !== undefined
  useEffect(() => {
    if (articleId == null || !loadArticle || hasDetail) return
    let cancelled = false
    setDetailError(null)
    void loadArticle(articleId).catch((error) => {
      if (cancelled) return
      const unavailable = error instanceof ApiError && error.status === 404
      setDetailError({
        unavailable,
        message: unavailable ? 'This article is no longer available.' : apiErrorMessage(error),
      })
    })
    return () => {
      cancelled = true
    }
  }, [articleId, hasDetail, loadArticle, retry])

  const fulltextId = !readOnly && hasContent && item?.url ? item.id : null
  const fulltext = useFulltext(fulltextId, autoExtract, loadFulltext)
  useReaderNotice(fulltext.error)
  const extracted = fulltext.body !== null
  const online = useSyncExternalStore(subscribeConnection, networkOnline)
  const imageBody = useArticleImages(
    !readOnly && online && hasContent ? item.id : null,
    extracted,
    loadImages,
  )
  const articleBody = imageBody ?? fulltext.body ?? item?.body ?? ''
  const attachment = articleLink(item?.attachmentUrl ?? '')
  const canExtract = Boolean(loadFulltext && fulltextId !== null)

  // Ref to the sandboxed article iframe so we can reach its document.
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const [themeRevision, setThemeRevision] = useState(0)
  const [loadedSource, setLoadedSource] = useState('')
  const scroll = useRef({ extracted, fraction: 0 })

  // The system theme can change without a React render. Watch the app's theme
  // attribute so the isolated article document receives the updated tokens.
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeRevision((revision) => revision + 1))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [])

  // Same-document anchors (e.g. footnotes: href="#fn:1") are blocked by the
  // sandbox — fragment-only navigation is suppressed. Since the frame is
  // allow-same-origin, the PARENT can read its document and scroll instead.
  // Attached on every iframe load (a new srcdoc swaps the whole document).
  const attachFrameNav = () => {
    const doc = frameRef.current?.contentDocument
    if (!doc || doc.URL !== 'about:srcdoc') return
    setLoadedSource(srcdoc)
    // A late image response or theme change replaces the frame document.
    // Keep the current viewport, not the saved Bookmark, across that swap.
    const page = doc.scrollingElement
    if (page) {
      const fraction = scroll.current.extracted === extracted ? scroll.current.fraction : 0
      scroll.current = { extracted, fraction }
      page.scrollTop = fraction * (page.scrollHeight - page.clientHeight)
      doc.addEventListener('scroll', () => {
        const range = page.scrollHeight - page.clientHeight
        if (range > 0 && frameRef.current?.contentDocument === doc) {
          scroll.current = { extracted, fraction: page.scrollTop / range }
        }
      })
    }
    const onClick = (e: MouseEvent) => {
      // Iframe elements belong to a different realm, so parent-window
      // instanceof checks fail. Use DOM properties to find the HTML anchor.
      const clicked = e.target as Element | null
      let node = clicked?.nodeType === 1 ? clicked : null
      while (node && node.tagName !== 'A') node = node.parentElement
      const a = node
      if (!a) return
      const href = a.getAttribute('href') ?? ''
      if (!href.startsWith('#')) return // external links already target=_blank
      e.preventDefault()
      const target = doc.getElementById(href.slice(1))
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      target.classList.add('footnote-flash')
      window.setTimeout(() => target.classList.remove('footnote-flash'), 1200)
    }
    // A reload swaps the document; remove-then-add keeps one listener per doc.
    doc.removeEventListener('click', onClick)
    doc.addEventListener('click', onClick)
  }

  const srcdoc = useMemo(() => {
    if (!item) return ''
    // Native content is allowlisted before storage. Keep the isolated frame
    // and resource-free custom CSS as independent rendering boundaries.
    // srcdoc is a separate document and cannot inherit the app's custom
    // properties. Resolve the existing theme tokens here and pass their
    // computed values into the frame, keeping one palette source of truth.
    const appTheme = getComputedStyle(document.documentElement)
    const panel = appTheme.getPropertyValue('--panel').trim()
    const text = appTheme.getPropertyValue('--text').trim()
    const accent = appTheme.getPropertyValue('--accent').trim()
    const border = appTheme.getPropertyValue('--border').trim()
    const colorScheme = appTheme.colorScheme
    const body =
      dimBoilerplate && fulltext.body === null
        ? dimRepeatedChunks(articleBody, recentBodies)
        : articleBody
    // Custom CSS must be resource-free AND HTML-raw-text-safe at this style sink.
    const nativePolicy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'${imageBody ? '; img-src data:' : ''}">`
    return `<!doctype html><html data-theme-revision="${themeRevision}" data-view="${extracted ? 'reader' : 'feed'}"><head><meta charset="utf-8">${nativePolicy}<style>
      :root { color-scheme: ${colorScheme}; --panel: ${panel}; --text: ${text}; --accent: ${accent}; --border: ${border}; }
      body { font-family: Charter, 'Bitstream Charter', 'Sitka Text', Cambria, serif; font-weight: normal; line-height: 1.55; max-width: 46rem; margin: 0 auto; padding: 0.5rem 1rem; color: var(--text); background: var(--panel); overflow-wrap: anywhere; word-break: break-word; }
      img { max-width: 100%; height: auto; }
      pre { max-width: 100%; overflow-x: auto; }
      table { display: block; width: max-content; max-width: calc(100vw - 2rem); overflow-x: auto; margin-left: 50%; transform: translateX(-50%); }
      table, th, td { border: 1px solid var(--border); border-collapse: collapse; }
      th, td { padding: 0.3rem 0.5rem; }
      a { color: var(--accent); overflow-wrap: anywhere; word-break: break-word; }
      .footnote-flash { outline: 2px solid var(--accent); outline-offset: 2px; }
    </style>
    ${articleCssMode === 'custom' && articleCss ? `<style>${sanitizeArticleCss(articleCss)}</style>` : ''}
    ${dimBoilerplate ? '<style>.dim-boilerplate { opacity: 0.15; }</style>' : ''}</head><body>${body}</body></html>`
  }, [
    item,
    articleBody,
    imageBody,
    articleCssMode,
    articleCss,
    dimBoilerplate,
    fulltext.body,
    extracted,
    recentBodies,
    themeRevision,
  ])

  const detailStatus = readOnly ? (
    <p className="p-4 text-app-muted">
      This article is not cached. Reconnect to load it.{' '}
      {onUnavailableReturn && <button onClick={onUnavailableReturn}>Return to stories</button>}
    </p>
  ) : detailError ? (
    <div role="alert" className="p-4 text-app-danger">
      {detailError.message}{' '}
      {detailError.unavailable ? (
        onUnavailableReturn && <button onClick={onUnavailableReturn}>Return to stories</button>
      ) : (
        <button onClick={() => setRetry((n) => n + 1)}>Retry</button>
      )}
    </div>
  ) : (
    <p className="flex items-center gap-2 p-4 text-app-muted">
      <Spinner /> Loading article…
    </p>
  )

  if (!item) {
    if (articleId != null) return detailStatus
    return (
      <div className="flex min-h-0 flex-col items-center justify-center overflow-y-auto p-6 text-app-muted">
        Select an item
      </div>
    )
  }

  return (
    <article className="flex min-h-0 flex-col overflow-y-auto p-4 md:px-6">
      <ReaderHeader
        item={item}
        focusTitle={focusTitle}
        actions={actions}
        readOnly={readOnly}
        bookmarkControls={
          hasContent && (
            <BookmarkControls
              key={extracted ? 'reader' : 'feed'}
              frame={frameRef}
              ready={!fulltext.pending && loadedSource === srcdoc}
              percent={extracted ? item.bookmarks?.reader : item.bookmarks?.feed}
              save={
                !readOnly && online
                  ? (percent) => actions.setBookmark(item.id, extracted, percent)
                  : undefined
              }
            />
          )
        }
        fulltextAction={
          canExtract
            ? {
                label:
                  fulltext.body !== null
                    ? 'Feed excerpt'
                    : fulltext.error
                      ? 'Retry full article'
                      : 'Full article',
                pending: fulltext.pending,
                toggle: fulltext.toggle,
              }
            : undefined
        }
      />
      <div className="mb-4 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-app-muted">
        <div className="flex min-w-0 flex-[1_1_12rem] items-baseline gap-x-2">
          <button
            type="button"
            className={`${item.author ? 'max-w-1/2' : 'max-w-full'} shrink-0 truncate border-0 bg-transparent p-0 text-xs text-app-accent hover:underline`}
            title={`${feedTitle(item.feedId)} — show this feed`}
            onClick={() => onFeedClick(item.feedId)}
          >
            {feedTitle(item.feedId)}
          </button>
          {item.author && (
            <span className="min-w-0 truncate" title={item.author}>
              by {item.author}
            </span>
          )}
        </div>
        {item.pubDate && (
          <span className="ml-auto max-w-full text-right">
            {new Date(item.pubDate).toLocaleString()}
          </span>
        )}
      </div>
      {canExtract && (
        <div role="status" className="sr-only">
          {fulltext.pending && 'Loading full article…'}
        </div>
      )}
      {attachment && (
        <div className="mb-2 text-sm">
          <a
            href={attachment}
            target="_blank"
            rel="noopener noreferrer"
            className="text-app-accent underline"
          >
            Open audio/video attachment
          </a>
        </div>
      )}
      {!readOnly && online && hasContent && loadPlayback && attachment.startsWith('https://') && (
        <ArticlePlayback
          key={JSON.stringify([playbackOwner, item.id, attachment])}
          id={item.id}
          attachment={attachment}
          load={loadPlayback}
        />
      )}
      {(readOnly || loadArticle) && !hasContent && articleId != null ? (
        detailStatus
      ) : (
        <iframe
          ref={frameRef}
          className="min-h-[20rem] w-full flex-1 rounded-md border border-app-border bg-app-panel"
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          srcDoc={srcdoc}
          title={item.title}
          onLoad={attachFrameNav}
        />
      )}
    </article>
  )
}
