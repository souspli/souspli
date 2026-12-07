// ── People: every key whose letters you hold, as a grid ─────────────────────
//
// One row per key, every row the same height, every column sortable, and a
// search box. Deliberately still just keys and names: there is no reputation
// here, no score, and no notion of anyone being trustworthy.
//
// Three kinds of name sit side by side and are never mixed:
//   Name        what YOU call the key. Local, private, yours.
//   Their name  what the key calls itself. A claim; quoted, and said to be one.
//   Address     the key. Always shown, because neither name is an identity.
//
// Everything is written with textContent; names arrive already sanitised by
// main, and are still only ever text here.

import {
  listPeople,
  PEOPLE_SORT_KEYS,
  type PeopleSort,
  type PeopleSortKey,
  type PeopleView,
  type PersonRow
} from './people-rows.js'

export interface PeopleDeps {
  shell: {
    peopleRows(): Promise<PersonRow[]>
    personMenu(scheme: string, key: string): Promise<{ action: string | null }>
    newVouch(scheme: string, key: string): Promise<{ error?: string }>
    resolveRecipient(input: string): Promise<{ ek: string; label: string; npub: string; known: boolean } | { error: string }>
    overlay(delta: 1 | -1): void
  }
  /** Hide or show the feed and the letter area, which this page covers. */
  setVisible(on: boolean): void
  /** Back to the Letters tab. */
  toLetters(): void
  nameKey(scheme: string, key: string, current: string | null): void
  subscribe(scheme: string, key: string, label: string, onDone: () => void): void
  writeTo(recipient: { ek: string; label: string; npub: string; known: boolean }): void
  /** Show this key's letters in the feed. */
  showLetters(key: string): void
  copy(text: string): void
  notify(msg: string, tone: 'success' | 'danger' | 'neutral'): void
  shortKey(scheme: string, key: string): string
  fullKey(scheme: string, key: string): string
  fmtTime(ms: number): string
}

const SORT_KEY = 'sh-people-sort'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function loadSort(): PeopleSort {
  try {
    const raw = JSON.parse(localStorage.getItem(SORT_KEY) ?? 'null') as { key?: unknown; desc?: unknown } | null
    if (raw && PEOPLE_SORT_KEYS.includes(raw.key as PeopleSortKey)) return { key: raw.key as PeopleSortKey, desc: raw.desc === true }
  } catch {
    /* unreadable: the default */
  }
  return { key: 'letters', desc: true }
}

export function createPeoplePage(deps: PeopleDeps): {
  root: HTMLElement
  open(): Promise<void>
  close(): void
  refresh(): void
  isOpen(): boolean
} {
  const { shell } = deps
  let isOpen = false
  let rows: PersonRow[] = []
  let view: PeopleView = 'all'
  let query = ''
  let sort = loadSort()

  const root = el('section', 'ppl-page')
  // The id the dialog had, so "People is open" still means one thing.
  root.setAttribute('data-testid', 'people-page')
  root.tabIndex = -1
  root.hidden = true

  const bar = el('div', 'ppl-bar')
  const title = el('h2', 'ppl-title', 'People')
  const search = el('input', 'evm-input ppl-search') as HTMLInputElement
  search.type = 'search'
  search.placeholder = 'Search names and addresses'
  search.spellcheck = false
  search.setAttribute('data-testid', 'people-search')
  search.setAttribute('aria-label', 'Search people')
  const views = el('div', 'ppl-views')
  const count = el('span', 'ppl-count')
  count.setAttribute('data-testid', 'people-count')
  bar.append(title, search, views, count)

  const lead = el(
    'p',
    'ppl-lead',
    'Every key whose letters you hold. Name is yours alone: it stays on this machine and says you recognise the key, not that you trust it. Their name is what the key calls itself, and anyone can claim any name. A vouch is the opposite of a name: it is signed, it travels, and it tells whoever receives it that you know this key. Naming is private; vouching is public.'
  )

  const head = el('div', 'ppl-row ppl-head')
  head.setAttribute('role', 'row')
  const list = el('div', 'ppl-list')
  list.setAttribute('data-testid', 'people-list')
  list.setAttribute('role', 'rowgroup')
  const table = el('div', 'ppl-table')
  table.setAttribute('role', 'table')
  table.setAttribute('aria-label', 'People')
  // The headings scroll with the rows' container (and stick to its top), so
  // they share its width: a scrollbar beside the rows cannot push the
  // columns out from under their headings.
  const scroller = el('div', 'ppl-scroll')
  scroller.append(head, list)
  table.append(scroller)
  root.append(bar, lead, table)

  const COLUMNS: { key: PeopleSortKey; label: string; cls: string; title: string; descFirst?: boolean }[] = [
    { key: 'name', label: 'Name', cls: 'ppl-c-name', title: 'What you call this key. Yours alone.' },
    { key: 'self', label: 'Their name', cls: 'ppl-c-self', title: 'What the key calls itself. A claim: anyone can pick any name.' },
    { key: 'address', label: 'Address', cls: 'ppl-c-addr', title: 'The key itself' },
    { key: 'letters', label: 'Letters', cls: 'ppl-c-letters', title: 'How many of their letters you hold', descFirst: true },
    { key: 'last', label: 'Last letter', cls: 'ppl-c-last', title: 'When the newest of them arrived', descFirst: true },
    { key: 'vouches', label: 'Vouches', cls: 'ppl-c-vouches', title: 'Vouches you hold about this key, and how many are from your tribe', descFirst: true }
  ]

  function paintHead(): void {
    head.replaceChildren()
    for (const c of COLUMNS) {
      const on = sort.key === c.key
      const b = el('button', `ppl-th ${c.cls}`, c.label + (on ? (sort.desc ? ' ▾' : ' ▴') : ''))
      b.setAttribute('role', 'columnheader')
      b.setAttribute('data-testid', `people-sort-${c.key}`)
      b.setAttribute('aria-sort', on ? (sort.desc ? 'descending' : 'ascending') : 'none')
      b.title = c.title
      b.addEventListener('click', () => {
        sort = on ? { key: c.key, desc: !sort.desc } : { key: c.key, desc: c.descFirst === true }
        try {
          localStorage.setItem(SORT_KEY, JSON.stringify(sort))
        } catch {
          /* private mode: the order lasts this session */
        }
        paint()
      })
      head.append(b)
    }
    head.append(el('span', 'ppl-th ppl-c-actions'))
  }

  function paintViews(): void {
    views.replaceChildren()
    const mk = (v: PeopleView, label: string, n: number): void => {
      const b = el('button', 'evm-btn evm-btn--ghost evm-btn--sm ppl-view', `${label} ${n}`)
      b.setAttribute('data-testid', `people-view-${v}`)
      b.setAttribute('data-count', String(n))
      if (view === v) b.classList.add('ppl-view--active')
      b.addEventListener('click', () => {
        view = v
        paint()
      })
      views.append(b)
    }
    mk('all', 'All', rows.length)
    mk('unnamed', 'Unnamed', rows.filter((r) => !r.name && !r.mine).length)
    mk('subscribed', 'Subscribed', rows.filter((r) => r.subscribed).length)
  }

  const labelOf = (r: PersonRow): string => r.name ?? (r.selfName ? `“${r.selfName}”` : deps.shortKey(r.authorScheme, r.authorKey))

  function act(r: PersonRow, action: string | null): void {
    switch (action) {
      case 'name':
        deps.nameKey(r.authorScheme, r.authorKey, r.name)
        break
      case 'vouch':
        void shell.newVouch(r.authorScheme, r.authorKey).then((res) => {
          if (res.error) deps.notify(`Could not start a vouch: ${res.error}`, 'danger')
          else deps.toLetters() // the draft is open there
        })
        break
      case 'write':
        void shell.resolveRecipient(`0x${r.authorKey}`).then((res) => {
          if ('error' in res) return deps.notify(res.error, 'danger')
          deps.toLetters()
          deps.writeTo(res)
        })
        break
      case 'subscribe':
        deps.subscribe(r.authorScheme, r.authorKey, labelOf(r), () => void load())
        break
      case 'letters':
        deps.showLetters(r.authorKey)
        break
      case 'copy-address':
        deps.copy(deps.fullKey(r.authorScheme, r.authorKey))
        deps.notify('Address copied.', 'neutral')
        break
    }
  }

  function rowEl(r: PersonRow): HTMLElement {
    const row = el('div', 'ppl-row')
    row.setAttribute('role', 'row')
    row.setAttribute('data-testid', 'people-row')
    row.setAttribute('data-author-key', r.authorKey)
    const full = deps.fullKey(r.authorScheme, r.authorKey)

    const name = el('div', 'ppl-cell ppl-c-name')
    if (r.name) {
      const n = el('span', 'ppl-name', r.name)
      n.setAttribute('data-testid', 'people-pet-name')
      n.title = r.note ? `${r.name}\n${r.note}` : r.name
      name.append(n)
      if (r.note) name.append(el('span', 'ppl-note', r.note))
    } else if (!r.mine) {
      name.append(el('span', 'ppl-none', 'not named'))
    }
    if (r.mine) name.append(el('span', 'evm-badge evm-badge--neutral ppl-you', 'you'))

    const self = el('div', 'ppl-cell ppl-c-self')
    if (r.selfName) {
      const s = el('span', 'ppl-self', `“${r.selfName}”`)
      s.setAttribute('data-testid', 'people-self-name')
      s.title = 'The name this key gave itself. Anyone can claim any name.'
      self.append(s)
    }

    const addr = el('div', 'ppl-cell ppl-c-addr')
    const a = el('span', 'evm-address evm-address--muted', deps.shortKey(r.authorScheme, r.authorKey))
    a.setAttribute('data-testid', 'people-address')
    a.title = full
    addr.append(a)

    const letters = el('div', 'ppl-cell ppl-c-letters')
    // Opens the feed on just this key, by its full address -- a name could
    // match somebody else too.
    const lb = el('button', 'ppl-letters', r.things === 1 ? '1 letter' : `${r.things} letters`) as HTMLButtonElement
    lb.setAttribute('data-testid', 'people-letters')
    lb.setAttribute('data-count', String(r.things))
    lb.title = 'Show these in the feed'
    lb.addEventListener('click', () => act(r, 'letters'))
    letters.append(lb)

    const last = el('div', 'ppl-cell ppl-c-last', r.lastSeen ? deps.fmtTime(r.lastSeen) : '')

    const vouches = el('div', 'ppl-cell ppl-c-vouches')
    if (r.vouches > 0) {
      const v = el('span', r.vouchesFromTribe > 0 ? 'ppl-vouches ppl-vouches--tribe' : 'ppl-vouches')
      v.setAttribute('data-testid', 'people-vouches')
      v.setAttribute('data-count', String(r.vouches))
      v.setAttribute('data-from-tribe', String(r.vouchesFromTribe))
      const n = r.vouches === 1 ? '1 vouch' : `${r.vouches} vouches`
      v.textContent = r.vouchesFromTribe === 0 ? `${n}, none from your tribe` : `${n}, ${r.vouchesFromTribe} from your tribe`
      v.title =
        r.vouchesFromTribe === 0
          ? `${n}, none from your tribe — nobody you have vouched for reaches this key.`
          : `${n}, ${r.vouchesFromTribe} from your tribe.`
      vouches.append(v)
    }

    const actions = el('div', 'ppl-cell ppl-c-actions')
    actions.setAttribute('data-testid', 'people-actions')
    if (!r.mine) {
      const btn = (label: string, testid: string, action: string, title: string, disabled = false): HTMLButtonElement => {
        const b = el('button', 'evm-btn evm-btn--secondary evm-btn--sm', label) as HTMLButtonElement
        b.setAttribute('data-testid', testid)
        b.title = title
        b.disabled = disabled
        b.addEventListener('click', () => act(r, action))
        return b
      }
      const sub = btn(
        r.subscribed ? 'Subscribed…' : 'Subscribe…',
        'people-subscribe',
        'subscribe',
        r.subscribed
          ? `Fetching ${r.feeds ? r.feeds.join(', ') : 'everything'} they post, as it arrives. Click to change or stop.`
          : r.sealable
            ? 'Fetch what they post on your relays as it arrives, instead of pressing Fetch on each one.'
            : 'None of their letters you hold names a relay key, so there is nothing to subscribe to.',
        !r.sealable && !r.subscribed
      )
      sub.setAttribute('data-subscribed', r.subscribed ? 'true' : 'false')
      actions.append(
        btn(r.name ? 'Rename…' : 'Name…', 'people-name', 'name', 'What you call this key. Stays on this machine.'),
        btn('Vouch…', 'people-vouch', 'vouch', 'Sign a statement that you know this key. This one travels.'),
        btn(
          'Write privately…',
          'people-write',
          'write',
          r.sealable
            ? 'Start a letter sealed to them, so only they and you can open it.'
            : 'None of their letters you hold names a private-letter key. Ask them for their npub and type it into New.',
          !r.sealable
        ),
        sub
      )
    }

    row.append(name, self, addr, letters, last, vouches, actions)
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      void shell.personMenu(r.authorScheme, r.authorKey).then(({ action }) => act(r, action))
    })
    return row
  }

  function paint(): void {
    paintHead()
    paintViews()
    const shown = listPeople(rows, view, query, sort)
    list.replaceChildren()
    list.setAttribute('data-count', String(rows.length))
    list.setAttribute('data-shown', String(shown.length))
    count.textContent = shown.length === rows.length ? `${rows.length} ${rows.length === 1 ? 'key' : 'keys'}` : `${shown.length} of ${rows.length}`
    if (rows.length === 0) {
      list.append(el('p', 'sh-hint ppl-empty', 'Nobody yet — admit something and its author appears here.'))
      return
    }
    if (shown.length === 0) {
      list.append(el('p', 'sh-hint ppl-empty', view === 'all' ? 'Nobody matches that.' : 'Nobody here matches that.'))
      return
    }
    for (const r of shown) list.append(rowEl(r))
  }

  let loadSeq = 0
  async function load(): Promise<void> {
    const seq = ++loadSeq
    const next = await shell.peopleRows().catch(() => [] as PersonRow[])
    if (seq !== loadSeq) return
    rows = next
    root.setAttribute('data-loaded', String(seq))
    paint()
  }

  let typing: ReturnType<typeof setTimeout> | null = null
  search.addEventListener('input', () => {
    if (typing) clearTimeout(typing)
    typing = setTimeout(() => {
      query = search.value
      paint()
    }, 120)
  })

  function close(): void {
    if (!isOpen) return
    isOpen = false
    root.hidden = true
    deps.setVisible(false)
    shell.overlay(-1)
  }

  root.addEventListener('keydown', (e) => {
    // A dialog over the page (name, subscribe) takes its own Escape.
    if (document.querySelector('.evm-modal-overlay')) return
    if (e.key === 'Escape') {
      e.preventDefault()
      if (search.value) {
        search.value = ''
        query = ''
        paint()
      } else close()
    } else if (e.key === '/' && document.activeElement !== search) {
      e.preventDefault()
      search.focus()
    }
  })

  let pending: ReturnType<typeof setTimeout> | null = null
  return {
    root,
    async open() {
      if (!isOpen) {
        isOpen = true
        root.hidden = false
        deps.setVisible(true)
        shell.overlay(1)
      }
      await load()
      root.focus()
    },
    close,
    refresh() {
      if (!isOpen) return
      if (pending) clearTimeout(pending)
      pending = setTimeout(() => void load(), 150)
    },
    isOpen: () => isOpen
  }
}
