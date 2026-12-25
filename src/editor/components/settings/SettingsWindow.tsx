import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import { currentBuildLabel } from '../../buildStamp'
import type { EditorState, EditorStore } from '../../store/store'
import { CloseIcon } from '../toolbarIcons'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { LiveEditingGroup } from './CollaborationCategory'
import { ConnectionsCategory, hasConnections } from './ConnectionsCategory'
import { GeneralCategory } from './GeneralCategory'
import { GraphicsCategory } from './GraphicsCategory'
import { NavigationCategory } from './NavigationCategory'
import { getShelfApi } from '../../parts/partShelf'
import { PartsCategory } from './PartsCategory'
import { Group, keepKeys, RevealProvider, Row, SearchScopeProvider, SM, type SettingsCategory } from './shared'
import { ShortcutsSection } from './ShortcutsSection'
import { Mouse3dGroup } from './Mouse3dGroup'

const M = defineMessages('settings', {
  settings: 'Settings',
  close: 'Close',
  categories: 'Settings categories',
  searchSettings: 'Search settings',
  searchResults: 'Settings matching “{query}”',
  noSettingMatch: 'No setting matches “{query}”',
  catGeneral: 'General',
  catNavigation: 'Navigation',
  catInput: 'Input devices',
  catParts: 'Parts',
  catCollaboration: 'Collaboration',
  catConnections: 'Connections',
  catGraphics: 'Graphics',
  catKeyboard: 'Keyboard',
  catAbout: 'About',
  build: 'Build',
  buildHint: 'the commit this window runs and the day it was made; click to copy it into a bug report',
})

/**
 * Settings: preferences and the keyboard editor, in one window with a category sidebar.
 *
 * Only settings with no other home belong here: the viewport toolbar owns the instant toggles (grid, flow
 * arrows, stats, snapping), and two controls for one state is a bug. What is left is mostly reload-scoped
 * graphics choices: a dialog can say "takes effect on the next load", a toolbar button cannot (see
 * ViewportToolbar.tsx).
 *
 * Everything here is about this browser. A value saved with the document must never be added to Settings, or it
 * would look personal while changing everyone's copy: a scene's own settings (its physics step rate) are in the
 * Inspector with nothing selected (inspector/scene.tsx).
 *
 * Debug flags (`?nobundle`, `?noinstancepool`, `?dpr`, `?msaa`, ...) stay URL flags:
 * they are A/B kill-switches and benchmark arms. A setting a user can leave on must be supported forever; a
 * flag lasts one load.
 *
 * Every category stays mounted and the unselected ones are hidden. A group a command opens Settings on (agent
 * connections, live link) reads its request as it mounts, wherever it sits, and the sidebar search filters the rows of
 * all of them at once.
 */
export interface SettingsOverlayProps {
  store: EditorStore
  state: EditorState
  /** which view opens first: the '?' chord and the Help menu land on Keyboard, the command on the last category */
  initialTab?: SettingsTab
  onClose: () => void
}

export type SettingsTab = 'preferences' | 'shortcuts'

const CATEGORY_LABEL: Record<SettingsCategory, MessageId> = {
  general: M.catGeneral,
  navigation: M.catNavigation,
  input: M.catInput,
  parts: M.catParts,
  collaboration: M.catCollaboration,
  connections: M.catConnections,
  graphics: M.catGraphics,
  keyboard: M.catKeyboard,
  about: M.catAbout,
}

const ORDER = Object.keys(CATEGORY_LABEL) as SettingsCategory[]

/** The last category chosen in the sidebar, for this tab's next open. */
const LAST_KEY = 'oip-web/settings-category'

function lastCategory(available: readonly SettingsCategory[]): SettingsCategory {
  try {
    const v = sessionStorage.getItem(LAST_KEY) as SettingsCategory | null
    if (v && available.includes(v)) return v
  } catch {
    // storage refused (a sandboxed frame): the default stands
  }
  return 'general'
}

function rememberCategory(c: SettingsCategory): void {
  try {
    sessionStorage.setItem(LAST_KEY, c)
  } catch {
    // not remembered; nothing else depends on it
  }
}

/** Which build this tab runs (buildStamp.ts), click to copy for a bug report. */
function BuildStamp(): ReactElement {
  const label = currentBuildLabel()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="settings-build"
      data-testid="settings-build"
      title={t(SM.copy)}
      onClick={() => {
        void navigator.clipboard?.writeText(label).then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          },
          () => {},
        )
      }}
    >
      {copied ? t(SM.copied) : label}
    </button>
  )
}

export function SettingsWindow({ store, state, initialTab = 'shortcuts', onClose }: SettingsOverlayProps): ReactElement {
  const [available] = useState(() => ORDER.filter((c) => (c !== 'connections' || hasConnections()) && (c !== 'parts' || getShelfApi() !== null)))
  const [category, setCategory] = useState<SettingsCategory>(() => (initialTab === 'shortcuts' ? 'keyboard' : lastCategory(available)))
  // the '?' chord while open goes to the keys, as it does on open
  useEffect(() => {
    if (initialTab === 'shortcuts') setCategory('keyboard')
  }, [initialTab])
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const searching = q !== ''
  /** the action currently recording a chord: owned here because Esc has to choose between
   *  cancelling the capture and closing the window, and only one handler can decide that */
  const [capturing, setCapturing] = useState<string | null>(null)
  const stopCapture = useCallback(() => setCapturing(null), [])
  const searchRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef(new Map<SettingsCategory, HTMLButtonElement>())

  const choose = (c: SettingsCategory, focus = false): void => {
    setCapturing(null)
    setQuery('')
    setCategory(c)
    rememberCategory(c)
    if (focus) tabRefs.current.get(c)?.focus()
  }

  // A group asked to be shown: select its category, then scroll it into view once that category is visible.
  const [pending, setPending] = useState<HTMLElement | null>(null)
  const reveal = useCallback((c: SettingsCategory, el: HTMLElement) => {
    setQuery('')
    setCategory(c)
    setPending(el)
  }, [])
  useEffect(() => {
    if (!pending) return
    pending.scrollIntoView({ block: 'start' })
    pending.classList.add('settings-revealed')
    // No cleanup cancels this timer: clearing `pending` re-runs the effect, and a cancelled timer leaves the mark on.
    setTimeout(() => pending.classList.remove('settings-revealed'), 1600)
    setPending(null)
  }, [pending])

  // a new category starts at its top
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [category, searching])

  // whether the search left anything to show, read from the rows the categories rendered
  const [noMatch, setNoMatch] = useState(false)
  useLayoutEffect(() => {
    setNoMatch(searching && !bodyRef.current?.querySelector('.setting-row, .shortcut-row'))
  }, [searching, q])

  // the selected tab takes focus as the window opens, so the arrow keys work at once
  useEffect(() => {
    tabRefs.current.get(category)?.focus({ preventScroll: true })
    // on open only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Capture-phase Esc: the editor controller also listens for Escape (deselect), and this window is the thing on
  // top, so it takes the key first. The narrowest gesture wins: a recording is cancelled first, then a search is
  // cleared, then the window closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (capturing) stopCapture()
      else if (query !== '' && document.activeElement === searchRef.current) setQuery('')
      else onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, capturing, stopCapture, query])

  const onTabKey = (e: ReactKeyboardEvent): void => {
    const i = available.indexOf(category)
    const to =
      e.key === 'ArrowDown' || e.key === 'ArrowRight'
        ? available[(i + 1) % available.length]
        : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
          ? available[(i - 1 + available.length) % available.length]
          : e.key === 'Home'
            ? available[0]
            : e.key === 'End'
              ? available[available.length - 1]
              : null
    if (!to) return
    // the editor would otherwise nudge the selection with the arrows
    e.preventDefault()
    e.stopPropagation()
    choose(to, true)
  }

  const content = (c: SettingsCategory): ReactElement => {
    switch (c) {
      case 'general':
        return <GeneralCategory />
      case 'navigation':
        return <NavigationCategory store={store} state={state} />
      case 'input':
        return <Mouse3dGroup />
      case 'parts':
        return <PartsCategory />
      case 'collaboration':
        return <LiveEditingGroup />
      case 'connections':
        return <ConnectionsCategory parts={state.scene.parts} />
      case 'graphics':
        return <GraphicsCategory store={store} state={state} />
      case 'keyboard':
        return <ShortcutsSection capturing={capturing} setCapturing={setCapturing} />
      case 'about':
        return (
          <Group title={t(M.catAbout)}>
            <Row label={t(M.build)} hint={t(M.buildHint)}>
              <BuildStamp />
            </Row>
          </Group>
        )
    }
  }

  return (
    // data-shortcuts-overlay is kept as the window's handle: it is the same window, reached by the same chord, and
    // the gates that drive the keyboard editor already address it by that name.
    <div
      className="author-backdrop settings-backdrop"
      data-shortcuts-overlay
      data-settings-tab={category === 'keyboard' ? 'shortcuts' : 'preferences'}
      onPointerDown={() => (capturing ? stopCapture() : onClose())}
    >
      <div className="settings-window" role="dialog" aria-modal="true" aria-labelledby="settings-title" onPointerDown={(e) => e.stopPropagation()}>
        <nav className="settings-sidebar">
          <h2 id="settings-title" className="settings-title">
            {t(M.settings)}
          </h2>
          <input
            ref={searchRef}
            className="settings-search"
            data-testid="settings-search"
            type="search"
            placeholder={t(M.searchSettings)}
            aria-label={t(M.searchSettings)}
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setCapturing(null)
              setQuery(e.target.value)
            }}
            onKeyDown={keepKeys}
          />
          <div className="settings-tabs" role="tablist" aria-orientation="vertical" aria-label={t(M.categories)} onKeyDown={onTabKey}>
            {available.map((c) => (
              <button
                key={c}
                ref={(el) => {
                  if (el) tabRefs.current.set(c, el)
                  else tabRefs.current.delete(c)
                }}
                type="button"
                role="tab"
                id={`settings-tab-${c}`}
                aria-controls={`settings-panel-${c}`}
                aria-selected={category === c}
                tabIndex={category === c ? 0 : -1}
                data-category={c}
                className={`settings-tab${category === c ? ' active' : ''}${searching ? ' muted' : ''}`}
                onClick={() => choose(c)}
              >
                {t(CATEGORY_LABEL[c])}
              </button>
            ))}
          </div>
        </nav>
        <div className="settings-pane">
          <div className="settings-pane-head">
            <h2 className="settings-pane-title">{searching ? t(M.searchResults, { query: query.trim() }) : t(CATEGORY_LABEL[category])}</h2>
            <button type="button" className="author-close" aria-label={t(M.close)} onClick={onClose}>
              <CloseIcon />
            </button>
          </div>
          <div className={`settings-body${searching ? ' searching' : ''}`} ref={bodyRef}>
            <RevealProvider value={reveal}>
              {available.map((c) => (
                <section
                  key={c}
                  id={`settings-panel-${c}`}
                  role="tabpanel"
                  aria-labelledby={`settings-tab-${c}`}
                  className="settings-category"
                  data-category={c}
                  hidden={!searching && c !== category}
                >
                  {searching && <h2 className="settings-category-title">{t(CATEGORY_LABEL[c])}</h2>}
                  <SearchScopeProvider query={q} title={t(CATEGORY_LABEL[c])}>
                    {content(c)}
                  </SearchScopeProvider>
                </section>
              ))}
            </RevealProvider>
            {noMatch && <p className="settings-empty">{t(M.noSettingMatch, { query: query.trim() })}</p>}
          </div>
        </div>
      </div>
    </div>
  )
}
