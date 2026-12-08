import { Dialog as NativeDialog } from '../../src/components/ui/Dialog'
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AddModal } from '../../src/components/feed/AddModal'
import { BaseDialog } from '../../src/components/ui/BaseDialog'
import { SettingsModal } from '../../src/components/settings/SettingsModal'
import '../../src/index.css'

const noop = () => {}
function FeedSettingsProbe({ onClose }: { onClose: () => void }) {
  return (
    <BaseDialog labelledBy="fixture-feed-title" onClose={onClose} restoreFocusTo="#feed">
      <h2 id="fixture-feed-title">Feed settings — Example feed</h2>
      <button aria-label="close" onClick={onClose}>
        Close
      </button>
      <label>
        Fixture value <input type="text" />
      </label>
    </BaseDialog>
  )
}
function Harness() {
  const [open, setOpen] = useState('')
  const [css, setCss] = useState('p { color: red; }')
  const [cssMode, setCssMode] = useState<'custom' | 'default'>('custom')
  const [stack, setStack] = useState('')
  const [extra, setExtra] = useState('')
  const close = () => setOpen('')
  useEffect(() => {
    const changeStack = (event: Event) => {
      const kind = (event as CustomEvent<string>).detail
      if (kind === 'reset') {
        setOpen('')
        setStack('')
        setExtra('')
      } else if (kind === 'remove-covered') {
        setOpen('')
      } else if (kind === 'third-feed') {
        setExtra('feed')
      } else if (kind.startsWith('replace-')) {
        setOpen(kind.slice('replace-'.length))
        setStack('')
        setExtra('')
      } else setStack(kind)
    }
    window.addEventListener('fixture-stack', changeStack)
    return () => window.removeEventListener('fixture-stack', changeStack)
  }, [])
  return (
    <>
      <button id="settings" onClick={() => setOpen('settings')}>
        Open settings
      </button>
      <button id="add" onClick={() => setOpen('add')}>
        Open add
      </button>
      <button id="feed" data-feed-id="42" onClick={() => setOpen('feed')}>
        Open feed settings
      </button>
      <button id="native" onClick={() => setOpen('native')}>
        Open native probe
      </button>
      <input id="background" aria-label="Background input" />
      <iframe
        className="block"
        title="Background article"
        srcDoc={
          '<button id="article" onclick="document.body.dataset.clicked = \'true\'">Article button</button>'
        }
      />
      {(open === 'native' || stack === 'native') && (
        <NativeDialog
          labelledBy="native-probe-title"
          onClose={stack === 'native' ? () => setStack('') : close}
        >
          <span id="native-probe-title">Native probe</span>
          <input aria-label="Native probe value" defaultValue="probe" />
          <button aria-label="close" onClick={stack === 'native' ? () => setStack('') : close}>
            Close
          </button>
        </NativeDialog>
      )}
      {(open === 'settings' || stack === 'settings') && (
        <SettingsModal
          feeds={[]}
          folders={[]}
          uiTheme="dark"
          articleCssMode={cssMode}
          articleCss={css}
          showFavicons
          singleClickRead
          dimBoilerplate
          onUiTheme={noop}
          onArticleCssMode={setCssMode}
          onArticleCss={setCss}
          onShowFavicons={noop}
          onSingleClickRead={noop}
          onDimBoilerplate={noop}
          onClose={stack === 'settings' ? () => setStack('') : close}
        />
      )}
      {(open === 'add' || stack === 'add') && (
        <AddModal
          mutate={async () => {
            throw new Error('Fixture does not submit writes')
          }}
          folders={[]}
          onClose={stack === 'add' ? () => setStack('') : close}
          onCreated={noop}
        />
      )}
      {(open === 'feed' || stack === 'feed' || extra === 'feed') && (
        <FeedSettingsProbe
          onClose={
            extra === 'feed' ? () => setExtra('') : stack === 'feed' ? () => setStack('') : close
          }
        />
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
)
