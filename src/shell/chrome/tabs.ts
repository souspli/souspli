// ── The tab strip ────────────────────────────────────────────────────────────
//
// Where you are in the window: Letters (the feed and the sealed view), or one
// of the pages that take the window over. It lives in the top bar, which is
// the chrome's alone -- a letter is a native view composited over the letter
// area and cannot draw here.
//
// That placement is the point. A letter can paint anything inside its own
// rectangle, including a convincing copy of the People page or of this strip.
// What it cannot do is change what THIS strip says: while a letter is on
// screen the strip reads Letters, and every other tab hides the letter view
// before it shows its page. So "which tab is lit" is a fact the human can
// trust, in the same way as the signed-by header.
//
// Labels are fixed strings from the chrome. Nothing a letter or a sender
// supplies is ever shown in the strip.

/** A page that takes the window over when its tab is chosen. */
export interface TabPage {
  open(arg?: unknown): void | Promise<void>
  close(): void
  isOpen(): boolean
}

export interface TabDef {
  id: string
  label: string
  title?: string
  testid: string
  /** The page this tab shows. Left out for Letters, which is every page closed. */
  page?: TabPage
  /** A tab that is not a page yet: it does this, and the strip stays put. */
  action?: () => void
}

export interface Tabs {
  root: HTMLElement
  /** Go to a tab: close whichever page is open, then open this one. */
  select(id: string, arg?: unknown): Promise<void>
  /** The tab that is showing: a page's id, or 'letters'. */
  current(): string
  /** Repaint from what is actually open. Pages close themselves (Escape, a
   *  link to a letter), and call this when they do. */
  sync(): void
}

export const LETTERS = 'letters'

export function createTabs(defs: TabDef[]): Tabs {
  const root = document.createElement('nav')
  root.className = 'sh-tabs'
  root.setAttribute('role', 'tablist')
  root.setAttribute('aria-label', 'Sections')
  root.setAttribute('data-testid', 'tabs')
  const buttons = new Map<string, HTMLButtonElement>()

  const current = (): string => defs.find((d) => d.page?.isOpen())?.id ?? LETTERS

  function sync(): void {
    const now = current()
    root.setAttribute('data-current', now)
    for (const [id, b] of buttons) {
      const on = id === now
      b.classList.toggle('sh-tab--active', on)
      b.setAttribute('aria-selected', on ? 'true' : 'false')
    }
  }

  async function select(id: string, arg?: unknown): Promise<void> {
    const def = defs.find((d) => d.id === id)
    if (!def) return
    if (def.action) {
      def.action()
      return
    }
    for (const d of defs) if (d !== def && d.page?.isOpen()) d.page.close()
    if (def.page) await def.page.open(arg)
    sync()
  }

  for (const d of defs) {
    const b = document.createElement('button')
    b.className = 'sh-tab'
    b.textContent = d.label
    b.setAttribute('role', 'tab')
    b.setAttribute('data-testid', d.testid)
    b.setAttribute('data-tab', d.id)
    if (d.title) b.title = d.title
    b.addEventListener('click', () => void select(d.id))
    buttons.set(d.id, b)
    root.append(b)
  }
  sync()
  return { root, select, current, sync }
}
