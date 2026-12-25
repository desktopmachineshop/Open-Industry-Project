import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import type { ReactElement, ReactNode, RefObject } from 'react'
import { defineMessages, t, type MessageId } from '../../../core/i18n'

/** Words every settings category uses. Declared once here; a repeated id with the same text is allowed (core/i18n.ts). */
export const SM = defineMessages('settings', {
  copy: 'Copy',
  copied: 'Copied',
  remove: 'Remove',
  reloadNow: 'Reload now',
})

/** The sidebar's categories, in their order. */
export type SettingsCategory = 'general' | 'navigation' | 'input' | 'parts' | 'collaboration' | 'connections' | 'graphics' | 'keyboard' | 'about'

/** a table entry's hint, resolved for display */
export const hintOf = (id: MessageId | undefined): string | undefined => (id === undefined ? undefined : t(id))

/**
 * The sidebar search, as the rows read it. `query` is lowercased and trimmed, '' when not searching. `all` is true
 * inside a category or group whose own title matched, so every row in it shows.
 */
interface SearchScope {
  query: string
  all: boolean
  /** the enclosing category's title: a group with the same title leaves its heading to the pane's */
  category: string
}

const SearchContext = createContext<SearchScope>({ query: '', all: false, category: '' })

/** The query a nested search box (the Keyboard list) follows while the sidebar search is in use. */
export function useSettingsQuery(): string {
  return useContext(SearchContext).query
}

/** The search scope a category or group gives its rows: everything when its own title matches the query. A category
 *  passes the query in; a group inherits it. */
export function SearchScopeProvider({ query, title, children }: { query?: string; title: string; children: ReactNode }): ReactElement {
  const outer = useContext(SearchContext)
  const q = query ?? outer.query
  const all = q !== '' && (outer.all || title.toLowerCase().includes(q))
  const category = query === undefined ? outer.category : title
  return <SearchContext.Provider value={{ query: q, all, category }}>{children}</SearchContext.Provider>
}

/** The id of the row label a control sits beside, so a control with no text of its own (a switch) is named by it. */
const RowLabelContext = createContext<string | undefined>(undefined)

/** One setting: its label and hint on the left, its control on the right. `keyCap` displays a printed button label beside the row label. */
export function Row({
  label,
  hint,
  warn,
  keyCap,
  children,
}: {
  label: string
  hint?: string
  /** the hint is a warning */
  warn?: boolean
  keyCap?: string
  children: ReactElement
}): ReactElement | null {
  const { query, all } = useContext(SearchContext)
  const labelId = useId()
  if (query !== '' && !all && !`${label}\n${hint ?? ''}\n${keyCap ?? ''}`.toLowerCase().includes(query)) return null
  return (
    <div className="setting-row">
      <span className="setting-text">
        <span className="setting-label" id={labelId}>
          {label}
          {keyCap && <kbd className="setting-keycap">{keyCap}</kbd>}
        </span>
        {hint && <span className={warn ? 'setting-hint setting-warning' : 'setting-hint'}>{hint}</span>}
      </span>
      <span className="setting-control">
        <RowLabelContext.Provider value={labelId}>{children}</RowLabelContext.Provider>
      </span>
    </div>
  )
}

/** A titled group of rows. A search for its title shows all of it. */
export function Group({
  title,
  testId,
  sectionRef,
  children,
}: {
  title: string
  testId?: string
  sectionRef?: RefObject<HTMLElement | null>
  children: ReactNode
}): ReactElement {
  const { category } = useContext(SearchContext)
  return (
    <section className="settings-group" data-testid={testId} ref={sectionRef}>
      {title !== category && <h3>{title}</h3>}
      <SearchScopeProvider title={title}>{children}</SearchScopeProvider>
    </section>
  )
}

/** An on/off switch, named by its row's label. The track's fill shows the state, so no On or Off text sits beside it. */
export function Switch({
  checked,
  onChange,
  testId,
  disabled,
}: {
  checked: boolean
  onChange: (on: boolean) => void
  testId?: string
  disabled?: boolean
}): ReactElement {
  const labelId = useContext(RowLabelContext)
  return (
    <span className="setting-switch">
      <input
        type="checkbox"
        role="switch"
        aria-labelledby={labelId}
        data-testid={testId}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="setting-switch-track" aria-hidden="true" />
    </span>
  )
}

export function CopyButton({ text, testId }: { text: string; testId: string }): ReactElement {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="setting-button"
      data-testid={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          },
          () => {},
        )
      }}
    >
      {t(copied ? SM.copied : SM.copy)}
    </button>
  )
}

/** Typing in a settings field must not drive the editor's shortcuts; Escape still reaches the window. */
export function keepKeys(e: { key: string; stopPropagation: () => void }): void {
  if (e.key !== 'Escape') e.stopPropagation()
}

/** How a group asks the window to show it: the window selects the category, then scrolls the group into view. */
export type RevealGroup = (category: SettingsCategory, el: HTMLElement) => void

const RevealContext = createContext<RevealGroup>(() => {})
export const RevealProvider = RevealContext.Provider

/**
 * A group that a command opens Settings on (agent connections, live link). `take` reads and clears the
 * module's request flag and `listen` hears a request made while Settings is open. The request is counted, and served
 * once `ready` (the group has rendered at its full height).
 */
export function useRevealRequest(
  category: SettingsCategory,
  take: () => boolean,
  listen: (l: () => void) => () => void,
  ready: boolean,
): RefObject<HTMLElement | null> {
  const reveal = useContext(RevealContext)
  const ref = useRef<HTMLElement>(null)
  const [asked, setAsked] = useState(() => (take() ? 1 : 0))
  const served = useRef(0)
  useEffect(
    () =>
      listen(() => {
        if (take()) setAsked((n) => n + 1)
      }),
    [listen, take],
  )
  useEffect(() => {
    if (ready && asked > served.current && ref.current) {
      served.current = asked
      reveal(category, ref.current)
    }
  }, [ready, asked, reveal, category])
  return ref
}
