import { Checkbox } from '@base-ui/react/checkbox'
import { useId, useLayoutEffect, useRef } from 'react'
import { IconExternalLink, IconX, IconCheck } from '@tabler/icons-react'
import type { ThemeSetting, ArticleCssMode } from '../../theme'
import { GIT_SHA, REPO_URL, deployLabel } from '../../version'
import { BaseDialog as Dialog } from '../ui/BaseDialog'
import { Seg } from '../ui/Seg'
import type { NewsFeed, NewsFolder } from '../../api/types'
import { downloadOpml } from '../../opml'
import type { RunMutation } from '../../store'
import { OpmlImport } from './OpmlImport'

interface Props {
  feeds: NewsFeed[]
  folders: NewsFolder[]
  mutate?: RunMutation
  uiTheme: ThemeSetting
  articleCssMode: ArticleCssMode
  articleCss: string
  showFavicons: boolean
  showNewspaperThumbnails?: boolean
  singleClickRead: boolean
  dimBoilerplate: boolean
  onUiTheme: (v: ThemeSetting) => void
  onArticleCssMode: (v: ArticleCssMode) => void
  onArticleCss: (v: string) => void
  onShowFavicons: (v: boolean) => void
  onShowNewspaperThumbnails?: (v: boolean) => void
  onSingleClickRead: (v: boolean) => void
  onDimBoilerplate: (v: boolean) => void
  onClose: () => void
}

export function SettingsModal({
  feeds,
  folders,
  mutate,
  uiTheme,
  articleCssMode,
  articleCss,
  showFavicons,
  showNewspaperThumbnails = false,
  singleClickRead,
  dimBoilerplate,
  onUiTheme,
  onArticleCssMode,
  onArticleCss,
  onShowFavicons,
  onShowNewspaperThumbnails,
  onSingleClickRead,
  onDimBoilerplate,
  onClose,
}: Props) {
  const titleId = useId()
  const cssId = useId()
  const cssHintId = useId()
  const boilerplateHintId = useId()
  const customOpen = articleCssMode === 'custom'
  const open = useRef(false)
  useLayoutEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])
  const close = () => {
    open.current = false
    onClose()
  }
  return (
    <Dialog
      labelledBy={titleId}
      onClose={close}
      className="modal max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto"
    >
      <div className="modal-head">
        <span id={titleId} className="muted">
          Settings
        </span>
        <button className="icon-btn" onClick={close} aria-label="close">
          <IconX className="btn-icon" aria-hidden="true" />
        </button>
      </div>
      <div className="settings-form">
        <div className="setting-row">
          <span className="setting-label">UI dark mode</span>
          <Seg<ThemeSetting>
            value={uiTheme}
            onChange={onUiTheme}
            options={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
              { value: 'system', label: 'System' },
            ]}
          />
        </div>
        <div className="setting-row">
          <span className="setting-label">Article CSS</span>
          <Seg<ArticleCssMode>
            value={articleCssMode}
            onChange={onArticleCssMode}
            options={[
              { value: 'default', label: 'Default' },
              { value: 'custom', label: 'Custom' },
            ]}
          />
        </div>
        {customOpen && (
          <div className="css-editor">
            <label className="sr-only" htmlFor={cssId}>
              Custom article CSS
            </label>
            <textarea
              id={cssId}
              aria-describedby={cssHintId}
              className="css-input"
              value={articleCss}
              onChange={(e) => onArticleCss(e.target.value)}
              placeholder={
                '/* Typography CSS with math/color functions and @media/@supports.\n   Entire sheet ignored for resources, var/env, custom properties,\n   other functions/at-rules, invalid syntax, or < characters. */'
              }
              spellCheck={false}
            />
            <div className="css-actions">
              <span id={cssHintId} className="muted hint">
                Applied live to the open article. Unsupported or resource-loading CSS is ignored.
              </span>
              <button
                className="danger-btn"
                onClick={() => {
                  onArticleCss('')
                  onArticleCssMode('default')
                }}
              >
                Reset to default
              </button>
            </div>
          </div>
        )}
        <div className="setting-row">
          <label className="setting-label checkbox">
            <Checkbox.Root
              checked={showFavicons}
              onCheckedChange={(checked) => onShowFavicons(checked === true)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-app-border bg-app-bg text-app-on-accent data-[checked]:bg-app-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
            >
              <Checkbox.Indicator aria-hidden>
                <IconCheck className="size-4" aria-hidden="true" />
              </Checkbox.Indicator>
            </Checkbox.Root>
            Show feed icons
          </label>
        </div>
        {onShowNewspaperThumbnails && (
          <div className="setting-row">
            <label className="setting-label checkbox">
              <Checkbox.Root
                checked={showNewspaperThumbnails}
                onCheckedChange={(checked) => onShowNewspaperThumbnails(checked === true)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-app-border bg-app-bg text-app-on-accent data-[checked]:bg-app-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
              >
                <Checkbox.Indicator aria-hidden>
                  <IconCheck className="size-4" aria-hidden="true" />
                </Checkbox.Indicator>
              </Checkbox.Root>
              Show newspaper thumbnails (online)
            </label>
          </div>
        )}
        <div className="setting-row">
          <label className="setting-label checkbox">
            <Checkbox.Root
              checked={singleClickRead}
              onCheckedChange={(checked) => onSingleClickRead(checked === true)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-app-border bg-app-bg text-app-on-accent data-[checked]:bg-app-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
            >
              <Checkbox.Indicator aria-hidden>
                <IconCheck className="size-4" aria-hidden="true" />
              </Checkbox.Indicator>
            </Checkbox.Root>
            Mark as read on single click
          </label>
        </div>
        <div className="flex flex-col gap-1">
          <label className="setting-label checkbox self-start">
            <Checkbox.Root
              checked={dimBoilerplate}
              aria-describedby={boilerplateHintId}
              onCheckedChange={(checked) => onDimBoilerplate(checked === true)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-app-border bg-app-bg text-app-on-accent data-[checked]:bg-app-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
            >
              <Checkbox.Indicator aria-hidden>
                <IconCheck className="size-4" aria-hidden="true" />
              </Checkbox.Indicator>
            </Checkbox.Root>
            Dim Boilerplate Text
          </label>
          <p id={boilerplateHintId} className="m-0 pl-6 text-xs text-app-muted">
            Compares recent articles from the same feed that you’ve opened and are still cached.
          </p>
        </div>
        <div className="setting-row">
          <a className="setting-label repo-link" href={REPO_URL} target="_blank" rel="noreferrer">
            dripfeed-web <IconExternalLink className="menu-icon" aria-hidden="true" />
          </a>
          <span className="muted commit-ref">
            <a href={`${REPO_URL}/commit/${GIT_SHA}`} target="_blank" rel="noreferrer">
              {deployLabel()}
            </a>
          </span>
        </div>
        <div className="setting-row">
          <button onClick={() => downloadOpml(feeds, folders)}>Export OPML</button>
        </div>
        {mutate ? (
          <OpmlImport mutate={mutate} isOpen={() => open.current} />
        ) : (
          <p className="m-0 text-sm text-app-muted">Connect to Dripfeed to import OPML.</p>
        )}
      </div>
    </Dialog>
  )
}
