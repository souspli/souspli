// ── The organizer, as a page ────────────────────────────────────────────────
//
// The feed is a narrow column of the newest letters. This is the other view of
// the same library: every letter, in a table that takes the whole window below
// the omnibar, to be sorted, searched, filed into folders, tagged, and cleared
// out many at a time. While it is up the cage views are hidden
// (shell.overlay), so everything here is trusted chrome.
//
// What crosses in from letters is text only, and the same terms as the feed
// hold: a title is the author's claim, sanitized in main and set with
// textContent; the name an author gives themselves is shown as theirs, never
// in place of yours; a folder and a tag are yours and never leave this machine.
//
// The table draws only the rows in view. A library of thousands is one array
// here and a few dozen nodes in the page.

import { compareRows, fmtBytes, type FilingRule, type FolderRow, type OrganizerRow, type Sort, type SortKey } from './organizer-rows.js'

export type { FolderRow, OrganizerRow }

/** The levels a letter can be marked, lowest first (src/shell/api/classification.ts). */
const LEVELS = ['UNCLASSIFIED', 'CLASSIFIED', 'SECRET', 'TOP SECRET']

export interface OrganizerApi {
  organizerRows(): Promise<OrganizerRow[]>
  folders(): Promise<FolderRow[]>
  filing(op: Record<string, unknown>): Promise<{ ok: boolean; error?: string; changed?: number; folder?: FolderRow }>
  thingMenu(hashes: string[]): Promise<{ action: string | null }>
  storage(): Promise<{ total: number; contents: number; originals: number; index: number; downloads: number; other: number }>
  classify(hashes: string[], marking: { level: number; codewords: string[] }): Promise<{ ok: boolean; error?: string; changed?: number }>
  rules(): Promise<FilingRule[]>
  people(): Promise<{ authorScheme: string; authorKey: string; name: string | null; selfName: string | null; sealable: boolean }[]>
  resolveRecipient(input: string): Promise<{ ek: string; label: string; npub: string; known: boolean } | { error: string }>
  forwardPlan(envelopeHash: string): Promise<Record<string, unknown>>
  sendWithComment(p: { hash: string; to: string; comment: string; expectMode: string }): Promise<Record<string, unknown>>
  relayArrivals(envelopeHash: string): Promise<{ relayUrl: string; poster: string; selfPosted: boolean; at: number }[]>
  overlay(delta: 1 | -1): void
}

export interface OrganizerDeps {
  shell: OrganizerApi
  /** Hide the rest of the layout while the page is up, and bring it back. */
  setVisible(on: boolean): void
  /** Open a letter in the sealed view (leaves the organizer). */
  openLetter(envelopeHash: string): void
  /** The dialog that gives a key your own name. */
  nameSender(scheme: string, key: string, current: string | null): void
  confirm(title: string, text: string, action: string): Promise<boolean>
  /** Register a dialog with the chrome: Escape, stacking, cage hiding. */
  trackOverlay(overlay: HTMLElement, onEscape?: () => void, onClose?: () => void): HTMLElement
  notify(msg: string, tone: 'success' | 'danger' | 'neutral'): void
  shortKey(scheme: string, key: string): string
  isMine(scheme: string, key: string): boolean
  fullKey(scheme: string, key: string): string
  fmtTime(ms: number): string
}

type View =
  | { kind: 'all' | 'unread' | 'toMe' | 'mine' | 'unfiled' | 'untagged' | 'unnamed' }
  | { kind: 'folder'; id: number }
  | { kind: 'tag'; tag: string }
  | { kind: 'type'; type: string }
  | { kind: 'sender'; scheme: string; key: string }

const SORT_STORE = 'sh-organizer-sort'
const OVERSCAN = 12

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

export function createOrganizerPage(deps: OrganizerDeps): {
  root: HTMLElement
  /** Open the page; on a folder, when one is named. */
  open(at?: { kind: 'folder'; id: number }): Promise<void>
  close(): void
  refresh(): void
  isOpen(): boolean
  /** The right-click menu for these letters, from wherever they are listed:
   *  the feed uses it too, with the page closed. */
  menu(hashes: string[]): Promise<void>
  /** The "Send with a comment" dialog for one letter. */
  send(envelopeHash: string): Promise<void>
} {
  const { shell } = deps
  const root = el('section', 'org-page')
  root.setAttribute('data-testid', 'organizer-page')
  root.hidden = true
  root.tabIndex = -1

  // ── State ──────────────────────────────────────────────────────────────────
  let isOpen = false
  let rows: OrganizerRow[] = []
  let folders: FolderRow[] = []
  let shown: OrganizerRow[] = []
  let view: View = { kind: 'all' }
  let search = ''
  let sort: Sort = { key: 'received', dir: -1 }
  try {
    const saved = JSON.parse(localStorage.getItem(SORT_STORE) ?? 'null') as Sort | null
    if (saved && ['title', 'type', 'from', 'size', 'received', 'folder', 'tags'].includes(saved.key))
      sort = { key: saved.key, dir: saved.dir === 1 ? 1 : -1 }
  } catch {
    /* no saved order: newest first */
  }
  const selection = new Set<string>()
  /** Where a shift-click or shift-arrow extends from, and where the keyboard is. */
  let anchor: string | null = null
  let cursor: string | null = null

  // ── Scaffold ───────────────────────────────────────────────────────────────
  const rail = el('nav', 'org-rail')
  rail.setAttribute('data-testid', 'org-rail')
  const center = el('div', 'org-center')
  const details = el('aside', 'org-details')
  details.setAttribute('data-testid', 'org-details')
  root.append(rail, center, details)

  const toolbar = el('div', 'org-toolbar')
  const heading = el('h2', 'org-heading')
  heading.setAttribute('data-testid', 'org-heading')
  const count = el('span', 'org-count')
  count.setAttribute('data-testid', 'org-count')
  const viewActions = el('span', 'org-view-actions')
  const searchBox = el('input', 'evm-input org-search') as HTMLInputElement
  searchBox.type = 'search'
  searchBox.placeholder = 'Search titles, names, addresses, tags'
  searchBox.spellcheck = false
  searchBox.setAttribute('data-testid', 'org-search')
  searchBox.setAttribute('aria-label', 'Search letters')
  const rulesBtn = el('button', 'evm-btn evm-btn--secondary evm-btn--sm', 'Rules…')
  rulesBtn.setAttribute('data-testid', 'org-rules-open')
  rulesBtn.title = 'File and tag letters as they arrive'
  const closeBtn = el('button', 'evm-btn evm-btn--ghost evm-btn--sm', 'Close')
  closeBtn.setAttribute('data-testid', 'org-close')
  toolbar.append(heading, count, viewActions, el('span', 'sh-spacer'), searchBox, rulesBtn, closeBtn)

  const bulk = el('div', 'org-bulk')
  bulk.setAttribute('data-testid', 'org-bulk')
  const head = el('div', 'org-row org-head')
  head.setAttribute('role', 'row')
  const list = el('div', 'org-list')
  list.setAttribute('data-testid', 'org-list')
  list.setAttribute('role', 'grid')
  const spacer = el('div', 'org-spacer')
  list.append(spacer)
  const senders = el('div', 'org-senders')
  senders.setAttribute('data-testid', 'org-senders')
  const empty = el('p', 'org-empty')
  center.append(toolbar, bulk, head, list, senders, empty)

  // ── Lookups ────────────────────────────────────────────────────────────────
  const folderById = (id: number | null): FolderRow | null => (id === null ? null : (folders.find((f) => f.id === id) ?? null))
  const folderPath = (id: number | null): string => {
    const parts: string[] = []
    for (let f = folderById(id), i = 0; f && i < 64; f = folderById(f.parentId), i++) parts.unshift(f.name)
    return parts.join(' / ')
  }
  const fromText = (r: OrganizerRow): string => (r.mine ? 'you' : (r.petname ?? deps.shortKey(r.authorScheme, r.authorKey)))
  const folderText = (r: OrganizerRow): string => folderPath(r.folderId)
  const senderId = (r: { authorScheme: string; authorKey: string }): string => `${r.authorScheme}:${r.authorKey}`
  const byHash = (h: string | null): OrganizerRow | null => (h ? (rows.find((r) => r.envelopeHash === h) ?? null) : null)
  const selected = (): OrganizerRow[] => shown.filter((r) => selection.has(r.envelopeHash))
  const dialogOpen = (): boolean => document.querySelector('.evm-modal-overlay') !== null

  function inView(r: OrganizerRow): boolean {
    switch (view.kind) {
      case 'all':
        return true
      case 'unread':
        return !r.read
      case 'toMe':
        return r.toMe
      case 'mine':
        return r.mine
      case 'unfiled':
        return r.folderId === null
      case 'untagged':
        return r.tags.length === 0
      case 'unnamed':
        return !r.mine && !r.petname
      case 'folder':
        return r.folderId === view.id
      case 'tag':
        return r.tags.includes(view.tag)
      case 'type':
        return r.type === view.type
      case 'sender':
        return r.authorScheme === view.scheme && r.authorKey === view.key
    }
  }

  function matches(r: OrganizerRow, words: string[]): boolean {
    if (words.length === 0) return true
    const hay = [
      r.title ?? '',
      r.petname ?? '',
      r.selfName ?? '',
      r.authorKey,
      deps.fullKey(r.authorScheme, r.authorKey),
      r.type,
      r.feed ?? '',
      folderText(r),
      r.tags.join(' ')
    ]
      .join('\n')
      .toLowerCase()
    return words.every((w) => hay.includes(w))
  }

  // ── Small dialogs ──────────────────────────────────────────────────────────
  function dialog(
    title: string,
    testid: string,
    build: (body: HTMLElement, footer: HTMLElement, close: () => void) => HTMLElement | null
  ): void {
    const overlay = el('div', 'evm-modal-overlay')
    const modal = el('div', 'evm-modal org-dialog')
    modal.setAttribute('data-testid', testid)
    const header = el('div', 'evm-modal-header')
    header.append(el('span', 'evm-modal-title', title))
    const body = el('div', 'evm-modal-body')
    const footer = el('div', 'evm-modal-footer')
    const close = (): void => overlay.remove()
    const focus = build(body, footer, close)
    modal.append(header, body, footer)
    overlay.append(modal)
    document.body.append(deps.trackOverlay(overlay, undefined, () => root.focus()))
    focus?.focus()
  }

  /** Ask for one line of text. Resolves null when dismissed. */
  function askText(title: string, label: string, initial: string, action: string): Promise<string | null> {
    return new Promise((resolve) => {
      let answered = false
      dialog(title, 'org-ask', (body, footer, close) => {
        const input = el('input', 'evm-input org-ask-input') as HTMLInputElement
        input.value = initial
        input.maxLength = 80
        input.setAttribute('data-testid', 'org-ask-input')
        input.setAttribute('aria-label', label)
        const lab = el('label', 'sh-hint', label)
        const cancel = el('button', 'evm-btn evm-btn--ghost', 'Cancel')
        const ok = el('button', 'evm-btn evm-btn--primary', action)
        ok.setAttribute('data-testid', 'org-ask-ok')
        const done = (v: string | null): void => {
          if (answered) return
          answered = true
          resolve(v)
          close()
        }
        cancel.addEventListener('click', () => done(null))
        ok.addEventListener('click', () => done(input.value))
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') done(input.value)
        })
        body.append(lab, input)
        footer.append(cancel, ok)
        // Dismissed by Escape: the chrome removes the overlay, and the promise
        // must still settle.
        const watch = new MutationObserver(() => {
          if (!body.isConnected) {
            watch.disconnect()
            if (!answered) {
              answered = true
              resolve(null)
            }
          }
        })
        watch.observe(document.body, { childList: true })
        input.select()
        return input
      })
    })
  }

  async function act(op: Record<string, unknown>): Promise<boolean> {
    const r = await shell.filing(op)
    if (!r.ok) deps.notify(r.error ?? 'That did not work.', 'danger')
    return r.ok
  }

  // ── Folder and tag actions ─────────────────────────────────────────────────
  async function newFolder(parentId: number | null): Promise<number | null> {
    const name = await askText(parentId === null ? 'New folder' : `New folder in ${folderPath(parentId)}`, 'Name', '', 'Create')
    if (name === null) return null
    const r = await shell.filing({ do: 'folder-create', name, parentId })
    if (!r.ok || !r.folder) {
      deps.notify(r.error ?? 'That did not work.', 'danger')
      return null
    }
    return r.folder.id
  }

  async function renameFolder(f: FolderRow): Promise<void> {
    const name = await askText('Rename folder', 'Name', f.name, 'Rename')
    if (name !== null) await act({ do: 'folder-rename', id: f.id, name })
  }

  async function removeFolder(f: FolderRow): Promise<void> {
    const ok = await deps.confirm(
      `Remove the folder “${f.name}”?`,
      f.parentId === null
        ? 'No letter is deleted. Letters in it become unfiled, and folders inside it move to the top.'
        : `No letter is deleted. Everything in it moves up to “${folderById(f.parentId)?.name ?? 'its parent'}”.`,
      'Remove folder'
    )
    if (!ok) return
    if ((await act({ do: 'folder-delete', id: f.id })) && view.kind === 'folder' && view.id === f.id) view = { kind: 'all' }
  }

  function moveDialog(hashes: string[]): void {
    if (hashes.length === 0) return
    dialog(hashes.length === 1 ? 'Move letter to…' : `Move ${hashes.length} letters to…`, 'org-move', (body, footer, close) => {
      const choose = async (folderId: number | null): Promise<void> => {
        close()
        await act({ do: 'file', hashes, folderId })
      }
      const options = el('div', 'org-pick')
      const none = el('button', 'org-pick-item', 'No folder')
      none.setAttribute('data-testid', 'org-move-none')
      none.addEventListener('click', () => void choose(null))
      options.append(none)
      const walk = (parent: number | null, depth: number): void => {
        for (const f of folders.filter((x) => x.parentId === parent)) {
          const b = el('button', 'org-pick-item', f.name)
          b.style.paddingLeft = `calc(var(--evm-space-3) + ${depth * 1.2}em)`
          b.setAttribute('data-testid', 'org-move-folder')
          b.setAttribute('data-folder-id', String(f.id))
          b.addEventListener('click', () => void choose(f.id))
          options.append(b)
          walk(f.id, depth + 1)
        }
      }
      walk(null, 0)
      body.append(options)
      const fresh = el('button', 'evm-btn evm-btn--secondary', 'New folder…')
      fresh.setAttribute('data-testid', 'org-move-new')
      fresh.addEventListener('click', () => {
        close()
        void newFolder(null).then((id) => (id === null ? undefined : act({ do: 'file', hashes, folderId: id })))
      })
      const cancel = el('button', 'evm-btn evm-btn--ghost', 'Cancel')
      cancel.addEventListener('click', close)
      footer.append(fresh, cancel)
      return (options.querySelector('button') as HTMLElement) ?? null
    })
  }

  /** SECRET//TINMAN, as it is written on the letter's row. */
  const bannerOf = (m: { level: number; codewords: string[] }): string => [LEVELS[m.level] ?? LEVELS[0], ...m.codewords].join('//')

  /** Mark letters with a level and codewords. The marking is yours and stays
   *  here; it decides what a program using the API may be shown. */
  function classifyDialog(hashes: string[]): void {
    if (hashes.length === 0) return
    const targets = rows.filter((r) => hashes.includes(r.envelopeHash))
    // Start from what they carry, when they all carry the same.
    const first = targets[0]?.marking ?? { level: 0, codewords: [] }
    const same = targets.every((r) => bannerOf(r.marking ?? { level: 0, codewords: [] }) === bannerOf(first))
    dialog(hashes.length === 1 ? 'Classification' : `Classification for ${hashes.length} letters`, 'org-classify', (body, footer, close) => {
      body.append(
        el('p', 'sh-hint', 'A level, and codewords if only some should have it. This is yours and stays on this computer. It decides what a program using the API is shown: one cleared for less does not see the letter at all.')
      )
      const level = el('select', 'evm-input') as HTMLSelectElement
      level.setAttribute('data-testid', 'org-classify-level')
      level.setAttribute('aria-label', 'Level')
      LEVELS.forEach((name, i) => {
        const o = el('option', '', name) as HTMLOptionElement
        o.value = String(i)
        level.append(o)
      })
      level.value = String(same ? first.level : 0)
      const words = el('input', 'evm-input org-ask-input') as HTMLInputElement
      words.placeholder = 'Codewords, separated by commas (e.g. TINMAN)'
      words.setAttribute('data-testid', 'org-classify-codewords')
      words.setAttribute('aria-label', 'Codewords')
      words.value = same ? first.codewords.join(', ') : ''
      if (!same) body.append(el('p', 'sh-hint', 'These letters are marked differently now. What you set here replaces it on all of them.'))
      const save = async (): Promise<void> => {
        const codewords = words.value.split(',').map((w) => w.trim()).filter(Boolean)
        const r = await shell.classify(hashes, { level: Number(level.value), codewords })
        if (!r.ok) return deps.notify(r.error ?? 'That could not be set.', 'danger')
        close()
        await load()
      }
      words.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void save()
      })
      body.append(level, words)
      const cancel = el('button', 'evm-btn evm-btn--ghost', 'Cancel')
      cancel.addEventListener('click', close)
      const ok = el('button', 'evm-btn evm-btn--primary', 'Set')
      ok.setAttribute('data-testid', 'org-classify-ok')
      ok.addEventListener('click', () => void save())
      footer.append(cancel, ok)
      return level
    })
  }

  function tagDialog(hashes: string[]): void {
    if (hashes.length === 0) return
    const targets = rows.filter((r) => hashes.includes(r.envelopeHash))
    dialog(hashes.length === 1 ? 'Tags' : `Tags for ${hashes.length} letters`, 'org-tag', (body, footer, close) => {
      const input = el('input', 'evm-input org-ask-input') as HTMLInputElement
      input.placeholder = 'Add tags, separated by commas'
      input.setAttribute('data-testid', 'org-tag-input')
      input.setAttribute('aria-label', 'Tags to add')
      const add = async (): Promise<void> => {
        const tags = input.value.split(',').map((t) => t.trim()).filter(Boolean)
        close()
        if (tags.length) await act({ do: 'tag', hashes, add: tags })
      }
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void add()
      })
      body.append(input)

      // What these letters carry now: press one to take it off them all.
      const carried = new Map<string, number>()
      for (const r of targets) for (const t of r.tags) carried.set(t, (carried.get(t) ?? 0) + 1)
      if (carried.size > 0) {
        body.append(el('p', 'sh-hint', 'On these letters now. Press one to remove it.'))
        const chips = el('div', 'org-chips')
        for (const [tag, n] of [...carried].sort()) {
          const chip = el('button', 'org-chip org-chip--on', n === targets.length ? `${tag} ×` : `${tag} (${n}) ×`)
          chip.setAttribute('data-testid', 'org-tag-remove')
          chip.setAttribute('data-tag', tag)
          chip.addEventListener('click', () => {
            close()
            void act({ do: 'tag', hashes, remove: [tag] })
          })
          chips.append(chip)
        }
        body.append(chips)
      }
      // Tags you already use elsewhere: press one to put it on.
      const others = allTags().filter((t) => (carried.get(t.tag) ?? 0) < targets.length)
      if (others.length > 0) {
        body.append(el('p', 'sh-hint', 'Your tags. Press one to add it.'))
        const chips = el('div', 'org-chips')
        for (const t of others) {
          const chip = el('button', 'org-chip', t.tag)
          chip.setAttribute('data-testid', 'org-tag-add')
          chip.setAttribute('data-tag', t.tag)
          chip.addEventListener('click', () => {
            close()
            void act({ do: 'tag', hashes, add: [t.tag] })
          })
          chips.append(chip)
        }
        body.append(chips)
      }
      const cancel = el('button', 'evm-btn evm-btn--ghost', 'Cancel')
      cancel.addEventListener('click', close)
      const ok = el('button', 'evm-btn evm-btn--primary', 'Add')
      ok.setAttribute('data-testid', 'org-tag-ok')
      ok.addEventListener('click', () => void add())
      footer.append(cancel, ok)
      return input
    })
  }

  async function deleteMany(hashes: string[]): Promise<void> {
    if (hashes.length === 0) return
    const one = hashes.length === 1 ? byHash(hashes[0]) : null
    const ok = await deps.confirm(
      one ? `Delete this ${one.type}?` : `Delete ${hashes.length} letters?`,
      'They are removed from this computer. Copies other people hold are not affected, and a letter you published stays published.',
      one ? 'Delete' : `Delete ${hashes.length}`
    )
    if (!ok) return
    const r = await shell.filing({ do: 'delete', hashes })
    if (!r.ok) deps.notify(r.error ?? 'That did not work.', 'danger')
    else {
      for (const h of hashes) selection.delete(h)
      deps.notify(r.changed === 1 ? 'Deleted 1 letter.' : `Deleted ${r.changed ?? 0} letters.`, 'neutral')
    }
  }

  const markRead = (hashes: string[], read: boolean): void => {
    if (hashes.length) void act({ do: 'read', hashes, read })
  }

  function nameSenderOf(r: OrganizerRow | null): void {
    if (r && !r.mine) deps.nameSender(r.authorScheme, r.authorKey, r.petname ?? null)
  }

  // ── Send with a comment ────────────────────────────────────────────────────
  // One letter, your words about it, sealed to one person. Main decides how
  // the letter travels and says so before anything is sent (forwardPlan); this
  // dialog shows that, takes the comment, and is the only confirmation there
  // is -- so everything the human is agreeing to is written on it.

  /** How the letter will travel, in words. `who` is main's label for the
   *  recipient; the modes are main's (see buildForward). */
  function travelText(mode: string | null, who: string, limitKb: number, error: string | null): string {
    switch (mode) {
      case 'enclosed':
        return `The letter travels inside your sealed comment. ${who} needs nothing else to read it.`
      case 'pointer':
        return `This letter is too large to travel inside a sealed comment (the limit through relays is ${limitKb} KB). ${who} gets your comment and where the letter can be fetched. Fetching it is their choice, and whoever serves it will see them ask.`
      case 'bare':
        return `This letter is too large to travel inside a sealed comment (the limit through relays is ${limitKb} KB), and nowhere to fetch it from is known. ${who} gets your comment and the letter’s fingerprint only. To give them the letter itself, export it from Share and send the file.`
      default:
        return error ?? 'This letter cannot be sent this way.'
    }
  }

  async function sendDialog(envelopeHash: string): Promise<void> {
    const [plan, people] = await Promise.all([shell.forwardPlan(envelopeHash), shell.people().catch(() => [])])
    if (plan.error && plan.mode === undefined) {
      deps.notify(String(plan.error), 'danger')
      return
    }
    let mode = typeof plan.mode === 'string' ? plan.mode : null
    const limitKb = Number(plan.limitKb ?? 32)
    const relays = Number(plan.relays ?? 0)
    const sealedOriginal = plan.sealed === true
    const what = typeof plan.title === 'string' && plan.title ? `“${plan.title}”` : sealedOriginal ? 'a sealed letter' : `this ${String(plan.type ?? 'letter')}`

    dialog('Send with a comment', 'org-send', (body, footer, close) => {
      const lead = el('p', 'sh-hint', `Sending ${what}, with your comment, sealed to one person.`)
      body.append(lead)

      // Who. People whose letters name a private-letter key, or a key typed in.
      let to: { ek: string; label: string; known: boolean } | null = null
      const pick = el('select', 'evm-select') as HTMLSelectElement
      pick.setAttribute('data-testid', 'org-send-to')
      pick.setAttribute('aria-label', 'Send to')
      pick.append(new Option('Choose who…', ''))
      for (const p of people) {
        if (deps.isMine(p.authorScheme, p.authorKey)) continue
        const short = deps.shortKey(p.authorScheme, p.authorKey)
        const name = p.name ?? (p.selfName ? `“${p.selfName}” ${short}` : short)
        const opt = new Option(p.sealable ? name : `${name} — no private-letter key known`, `0x${p.authorKey}`)
        opt.disabled = !p.sealable
        opt.setAttribute('data-author-key', p.authorKey)
        pick.append(opt)
      }
      const typed = el('input', 'evm-input') as HTMLInputElement
      typed.placeholder = 'or paste an npub or address'
      typed.spellcheck = false
      typed.setAttribute('data-testid', 'org-send-key')
      typed.setAttribute('aria-label', 'Recipient key')
      const toLine = el('div', 'org-send-to')
      toLine.append(pick, typed)
      const toNote = el('p', 'sh-hint org-send-note')
      toNote.setAttribute('data-testid', 'org-send-to-note')

      const comment = el('textarea', 'evm-textarea org-send-comment') as HTMLTextAreaElement
      comment.placeholder = 'Your comment'
      comment.maxLength = Number(plan.maxComment ?? 4000)
      comment.setAttribute('data-testid', 'org-send-comment')
      comment.setAttribute('aria-label', 'Your comment')

      const how = el('p', 'org-send-how')
      how.setAttribute('data-testid', 'org-send-how')
      const terms = el('p', 'sh-hint')
      terms.setAttribute('data-testid', 'org-send-terms')
      const warn = el('p', 'org-send-warn')
      warn.setAttribute('data-testid', 'org-send-warn')

      const cancel = el('button', 'evm-btn evm-btn--ghost', 'Cancel')
      cancel.addEventListener('click', close)
      const send = el('button', 'evm-btn evm-btn--primary', 'Seal and send') as HTMLButtonElement
      send.setAttribute('data-testid', 'org-send-ok')

      const paint = (): void => {
        const who = to?.label ?? 'The recipient'
        how.textContent = travelText(mode, who, limitKb, typeof plan.error === 'string' ? plan.error : null)
        how.setAttribute('data-mode', mode ?? 'none')
        // Spec §7: said in plain words at the point of sealing.
        terms.textContent = `Sealed so that only ${to?.label ?? 'the person you choose'} and you can open it, and sent through your ${relays === 1 ? 'relay' : `${relays} relays`} under a one-time key. A seal is not a lock on what happens next: they can pass on both your comment and the letter.`
        const warnings: string[] = []
        if (sealedOriginal && mode === 'enclosed')
          warnings.push(`This letter was sealed to you. Sending it lets ${to?.label ?? 'the recipient'} read it, with its author’s signature intact, and its author is not told.`)
        if (to && !to.known) warnings.push('That is a key you typed in. Nothing proves whose it is.')
        if (relays === 0) warnings.push('You have no relays to send through. Add one under File → Relays.')
        warn.textContent = warnings.join(' ')
        warn.hidden = warnings.length === 0
        send.disabled = !to || !comment.value.trim() || mode === null || relays === 0
      }

      const choose = async (input: string): Promise<void> => {
        to = null
        toNote.textContent = ''
        if (input) {
          const r = await shell.resolveRecipient(input)
          if ('error' in r) toNote.textContent = r.error
          else to = r
        }
        paint()
      }
      pick.addEventListener('change', () => {
        typed.value = ''
        void choose(pick.value)
      })
      let typing: ReturnType<typeof setTimeout> | null = null
      typed.addEventListener('input', () => {
        pick.value = ''
        if (typing) clearTimeout(typing)
        typing = setTimeout(() => void choose(typed.value.trim()), 250)
      })
      comment.addEventListener('input', paint)

      send.addEventListener('click', () => {
        if (!to || mode === null) return
        send.disabled = true
        void shell.sendWithComment({ hash: envelopeHash, to: to.ek, comment: comment.value, expectMode: mode }).then((r) => {
          if (typeof r.changed === 'string') {
            // How it would travel is no longer what this dialog said. Nothing
            // was sent: say the new truth, and let them decide again.
            mode = r.changed
            paint()
            deps.notify('How this letter would travel has changed. Read the note again before sending.', 'neutral')
            return
          }
          if (r.error) {
            toNote.textContent = String(r.error)
            paint()
            return
          }
          close()
          if (r.ok) deps.notify(`Sent to ${String(r.to)}, sealed, through ${r.posted === 1 ? '1 relay' : `${String(r.posted)} relays`}.`, 'success')
          else deps.notify(`Sealed and saved, but no relay took it${r.relayError ? `: ${String(r.relayError)}` : ''}. It is in your feed; send it again from Share.`, 'danger')
        })
      })

      body.append(toLine, toNote, comment, how, warn, terms)
      footer.append(cancel, send)
      paint()
      return pick
    })
  }

  // ── Filing rules ───────────────────────────────────────────────────────────
  // "Letters from this sender go in that folder." Applied by the library as a
  // letter is admitted; this is only where they are listed and made.

  /** What a rule matches, in words. A sender is shown by your name for it or
   *  its address; a feed and a type are other people's words, quoted. */
  function ruleSubject(kind: FilingRule['kind'], scheme: string, value: string): string {
    if (kind === 'sender') {
      const sample = rows.find((r) => r.authorScheme === scheme && r.authorKey === value)
      return `From ${sample?.petname ?? deps.shortKey(scheme, value)}`
    }
    return kind === 'feed' ? `Feed “${value}”` : `Type “${value}”`
  }

  async function rulesDialog(preset?: { kind: FilingRule['kind']; scheme: string; value: string; folderId: number | null }): Promise<void> {
    const rules = await shell.rules()
    dialog('Filing rules', 'org-rules', (body, footer, close) => {
      body.append(
        el(
          'p',
          'sh-hint',
          'Letters that match a rule are put in its folder and given its tags as they arrive. A rule never moves a letter you have already filed.'
        )
      )
      const listBox = el('div', 'org-rules-list')
      listBox.setAttribute('data-testid', 'org-rules-list')
      if (rules.length === 0) listBox.append(el('p', 'org-rail-none', 'No rules yet.'))
      for (const rule of rules) {
        const line = el('div', 'org-rule')
        line.setAttribute('data-testid', 'org-rule')
        line.setAttribute('data-rule-id', String(rule.id))
        const what = el('span', 'org-rule-what', ruleSubject(rule.kind, rule.scheme, rule.value))
        if (rule.kind === 'sender') what.title = deps.fullKey(rule.scheme, rule.value)
        const then = el('span', 'org-rule-then')
        const bits: string[] = []
        if (rule.folderId !== null) bits.push(`folder ${folderPath(rule.folderId) || '(gone)'}`)
        if (rule.tags.length) bits.push(`tag${rule.tags.length === 1 ? '' : 's'} ${rule.tags.join(', ')}`)
        then.textContent = `→ ${bits.join(' · ')}`
        const remove = small('Remove', 'org-rule-remove', () => {
          close()
          void act({ do: 'rule-delete', id: rule.id }).then(() => rulesDialog())
        }, 'ghost')
        line.append(what, then, remove)
        listBox.append(line)
      }
      body.append(listBox)

      // A new rule: what to match, then where it goes.
      body.append(el('h4', 'org-rules-new', preset ? 'New rule for this sender' : 'New rule'))
      const form = el('div', 'org-rule-form')
      const when = el('select', 'evm-select') as HTMLSelectElement
      when.setAttribute('data-testid', 'org-rule-when')
      when.setAttribute('aria-label', 'Letters that match')
      const option = (label: string, value: string): HTMLOptionElement => {
        const o = el('option', undefined, label)
        o.value = value
        return o
      }
      // The choices are what the library actually holds, so a rule can only
      // be made for a sender, feed or type that exists.
      const choices = new Map<string, { kind: FilingRule['kind']; scheme: string; value: string }>()
      const offer = (kind: FilingRule['kind'], scheme: string, value: string): string => {
        const id = `${kind}\n${scheme}\n${value}`
        if (!choices.has(id)) {
          choices.set(id, { kind, scheme, value })
          when.append(option(ruleSubject(kind, scheme, value), id))
        }
        return id
      }
      const presetId = preset ? offer(preset.kind, preset.scheme, preset.value) : null
      const senderCount = new Map<string, { r: OrganizerRow; n: number }>()
      for (const r of rows) {
        if (r.mine) continue
        const g = senderCount.get(senderId(r))
        if (g) g.n++
        else senderCount.set(senderId(r), { r, n: 1 })
      }
      for (const { r } of [...senderCount.values()].sort((a, b) => b.n - a.n)) offer('sender', r.authorScheme, r.authorKey)
      for (const feed of [...new Set(rows.map((r) => r.feed).filter((f): f is string => !!f))].sort()) offer('feed', '', feed)
      for (const type of [...new Set(rows.map((r) => r.type))].sort()) offer('type', '', type)
      if (presetId) when.value = presetId

      const into = el('select', 'evm-select') as HTMLSelectElement
      into.setAttribute('data-testid', 'org-rule-folder')
      into.setAttribute('aria-label', 'Folder')
      into.append(option('No folder', ''))
      const walk = (parent: number | null, depth: number): void => {
        for (const f of folders.filter((x) => x.parentId === parent)) {
          into.append(option(`${'\u2003'.repeat(depth)}${f.name}`, String(f.id)))
          walk(f.id, depth + 1)
        }
      }
      walk(null, 0)
      if (preset?.folderId) into.value = String(preset.folderId)
      else if (view.kind === 'folder') into.value = String(view.id)
      const tagsIn = el('input', 'evm-input') as HTMLInputElement
      tagsIn.placeholder = 'Tags, separated by commas'
      tagsIn.setAttribute('data-testid', 'org-rule-tags')
      tagsIn.setAttribute('aria-label', 'Tags')
      const lab = (text: string, control: HTMLElement): HTMLElement => {
        const l = el('label', 'org-rule-field')
        l.append(el('span', 'sh-hint', text), control)
        return l
      }
      form.append(lab('Letters matching', when), lab('go in', into), lab('and are tagged', tagsIn))
      body.append(form)
      if (choices.size === 0) body.append(el('p', 'org-rail-none', 'There is nothing to make a rule from yet.'))

      const existing = el('label', 'org-rule-existing')
      const also = el('input') as HTMLInputElement
      also.type = 'checkbox'
      also.checked = true
      also.setAttribute('data-testid', 'org-rule-existing')
      existing.append(also, el('span', undefined, 'Also apply to letters I already have'))
      body.append(existing)

      const applyAll = small('Apply all rules now', 'org-rules-apply', () => {
        close()
        void shell.filing({ do: 'rules-apply' }).then((r) => {
          deps.notify(r.changed === 1 ? 'Filed 1 letter.' : `Filed ${r.changed ?? 0} letters.`, 'neutral')
        })
      })
      const cancel = el('button', 'evm-btn evm-btn--ghost', 'Close')
      cancel.addEventListener('click', close)
      const add = el('button', 'evm-btn evm-btn--primary', 'Add rule')
      add.setAttribute('data-testid', 'org-rule-add')
      add.disabled = choices.size === 0
      add.addEventListener('click', () => {
        const chosen = choices.get(when.value)
        if (!chosen) return
        const tags = tagsIn.value.split(',').map((t) => t.trim()).filter(Boolean)
        const folderId = into.value ? Number(into.value) : null
        if (folderId === null && tags.length === 0) {
          deps.notify('A rule needs a folder or a tag to give.', 'danger')
          return
        }
        close()
        void (async () => {
          if (!(await act({ do: 'rule-save', ...chosen, folderId, tags }))) return
          if (also.checked) {
            const r = await shell.filing({ do: 'rules-apply' })
            deps.notify(r.changed ? `Rule added. Filed ${r.changed} letter${r.changed === 1 ? '' : 's'} you already had.` : 'Rule added.', 'success')
          } else deps.notify('Rule added.', 'success')
        })()
      })
      footer.append(...(rules.length > 0 ? [applyAll] : []), cancel, add)
      return when
    })
  }

  // ── The right-click menu ───────────────────────────────────────────────────
  // Main shows it and says what was chosen; what each item does is here, and
  // is the same thing its key or button does.
  async function menu(hashes: string[]): Promise<void> {
    if (hashes.length === 0) return
    const { action } = await shell.thingMenu(hashes)
    if (!action) return
    // Called from the feed, the page may never have been opened: what follows
    // names folders, tags and the letter itself, so the library is read first.
    if (!isOpen && action !== 'open') await load()
    const first = byHash(hashes[0])
    switch (action) {
      case 'open':
        deps.openLetter(hashes[0])
        break
      case 'send':
        await sendDialog(hashes[0])
        break
      case 'move':
        moveDialog(hashes)
        break
      case 'tag':
        tagDialog(hashes)
        break
      case 'classify':
        classifyDialog(hashes)
        break
      case 'read':
        markRead(hashes, true)
        break
      case 'unread':
        markRead(hashes, false)
        break
      case 'name':
        nameSenderOf(first)
        break
      case 'rule':
        if (first) void rulesDialog({ kind: 'sender', scheme: first.authorScheme, value: first.authorKey, folderId: first.folderId })
        break
      case 'copy-address':
        if (first) {
          void navigator.clipboard?.writeText(deps.fullKey(first.authorScheme, first.authorKey)).catch(() => {})
          deps.notify('Address copied.', 'neutral')
        }
        break
      case 'delete':
        await deleteMany(hashes)
        break
    }
  }

  // ── Rail ───────────────────────────────────────────────────────────────────
  function allTags(): { tag: string; things: number }[] {
    const n = new Map<string, number>()
    for (const r of rows) for (const t of r.tags) n.set(t, (n.get(t) ?? 0) + 1)
    return [...n].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, things]) => ({ tag, things }))
  }

  const sameView = (a: View, b: View): boolean => JSON.stringify(a) === JSON.stringify(b)

  function setView(next: View): void {
    view = next
    selection.clear()
    anchor = cursor = null
    list.scrollTop = 0
    render()
  }

  function railItem(label: string, n: number | null, target: View, testid: string, depth = 0): HTMLButtonElement {
    const b = el('button', 'org-rail-item')
    if (sameView(view, target)) b.classList.add('org-rail-item--on')
    b.style.paddingLeft = `calc(var(--evm-space-3) + ${depth * 1.1}em)`
    b.setAttribute('data-testid', testid)
    b.append(el('span', 'org-rail-label', label))
    if (n !== null) b.append(el('span', 'org-rail-n', String(n)))
    b.addEventListener('click', () => setView(target))
    return b
  }

  /** What a drag is carrying. Kept here rather than in the drag's data: the
   *  chrome is the only page, so there is nobody else to hand it to. */
  let dragging: { letters: string[] } | { folder: number } | null = null

  function dropTarget(node: HTMLElement, folderId: number | null): void {
    node.addEventListener('dragover', (e) => {
      if (!dragging) return
      if ('folder' in dragging && dragging.folder === folderId) return
      e.preventDefault()
      node.classList.add('org-drop')
    })
    node.addEventListener('dragleave', () => node.classList.remove('org-drop'))
    node.addEventListener('drop', (e) => {
      e.preventDefault()
      node.classList.remove('org-drop')
      const d = dragging
      dragging = null
      if (!d) return
      if ('letters' in d) void act({ do: 'file', hashes: d.letters, folderId })
      else void act({ do: 'folder-move', id: d.folder, parentId: folderId })
    })
  }

  function renderRail(): void {
    rail.replaceChildren()
    const n = (pred: (r: OrganizerRow) => boolean): number => rows.reduce((a, r) => a + (pred(r) ? 1 : 0), 0)
    const unnamedSenders = new Set(rows.filter((r) => !r.mine && !r.petname).map(senderId)).size
    rail.append(
      railItem('All letters', rows.length, { kind: 'all' }, 'org-view-all'),
      railItem('Unread', n((r) => !r.read), { kind: 'unread' }, 'org-view-unread'),
      railItem('To you', n((r) => r.toMe), { kind: 'toMe' }, 'org-view-toMe'),
      railItem('Yours', n((r) => r.mine), { kind: 'mine' }, 'org-view-mine'),
      railItem('Unfiled', n((r) => r.folderId === null), { kind: 'unfiled' }, 'org-view-unfiled'),
      railItem('Untagged', n((r) => r.tags.length === 0), { kind: 'untagged' }, 'org-view-untagged'),
      railItem('Unnamed senders', unnamedSenders, { kind: 'unnamed' }, 'org-view-unnamed')
    )

    const fh = el('div', 'org-rail-head')
    fh.append(el('span', undefined, 'Folders'))
    const add = el('button', 'evm-btn evm-btn--ghost evm-btn--sm org-rail-add', '+ New')
    add.setAttribute('data-testid', 'org-folder-new')
    add.title = 'New folder'
    add.addEventListener('click', () => void newFolder(null))
    fh.append(add)
    // Dropping on the heading puts a folder at the top, or un-files letters.
    dropTarget(fh, null)
    rail.append(fh)
    const inFolder = new Map<number, number>()
    for (const r of rows) if (r.folderId !== null) inFolder.set(r.folderId, (inFolder.get(r.folderId) ?? 0) + 1)
    const walk = (parent: number | null, depth: number): void => {
      for (const f of folders.filter((x) => x.parentId === parent)) {
        const item = railItem(f.name, inFolder.get(f.id) ?? 0, { kind: 'folder', id: f.id }, 'org-folder', depth)
        item.setAttribute('data-folder-id', String(f.id))
        item.setAttribute('data-folder-name', f.name)
        item.title = folderPath(f.id)
        item.draggable = true
        item.addEventListener('dragstart', () => {
          dragging = { folder: f.id }
        })
        item.addEventListener('dragend', () => {
          dragging = null
        })
        dropTarget(item, f.id)
        rail.append(item)
        walk(f.id, depth + 1)
      }
    }
    walk(null, 0)
    if (folders.length === 0) rail.append(el('p', 'org-rail-none', 'None yet. Drag letters onto a folder to file them.'))

    const tags = allTags()
    if (tags.length > 0) {
      rail.append(el('div', 'org-rail-head', 'Tags'))
      for (const t of tags) {
        const item = railItem(t.tag, t.things, { kind: 'tag', tag: t.tag }, 'org-tag')
        item.setAttribute('data-tag', t.tag)
        rail.append(item)
      }
    }

    const types = new Map<string, number>()
    for (const r of rows) types.set(r.type, (types.get(r.type) ?? 0) + 1)
    if (types.size > 1) {
      rail.append(el('div', 'org-rail-head', 'Types'))
      for (const [type, things] of [...types].sort((a, b) => a[0].localeCompare(b[0]))) {
        const item = railItem(type, things, { kind: 'type', type }, 'org-type')
        item.setAttribute('data-type', type)
        rail.append(item)
      }
    }
    rail.append(storageBox)
  }

  // ── What all of it takes on disk ───────────────────────────────────────────
  // Measured by the shell from the profile folder itself, so it is what the
  // disk says and not a sum of what letters claim. Asked when the page opens
  // and when letters come or go; a library of thousands takes a moment to add up.
  const storageBox = el('div', 'org-storage')
  storageBox.setAttribute('data-testid', 'org-storage')
  let storageAsked = 0
  async function loadStorage(): Promise<void> {
    const mine = ++storageAsked
    const u = await shell.storage().catch(() => null)
    if (mine !== storageAsked || !u) return
    const line = (label: string, bytes: number, title: string): HTMLElement => {
      const row = el('div', 'org-storage-row')
      row.title = title
      row.append(el('span', '', label), el('span', 'org-storage-size', fmtBytes(bytes)))
      return row
    }
    const total = el('div', 'org-storage-row org-storage-total')
    total.setAttribute('data-testid', 'org-storage-total')
    total.append(el('span', '', 'On disk'), el('span', 'org-storage-size', fmtBytes(u.total)))
    storageBox.replaceChildren(
      el('div', 'org-rail-head', 'Storage'),
      total,
      line('Contents', u.contents, 'What letters are made of: their programs, text and attachments, each kept once however many letters use it.'),
      line('Original files', u.originals, 'Each letter exactly as it arrived, signed. Kept so it can be shared, exported and checked again.'),
      line('Index', u.index, 'The database of what is here: titles, senders, folders, tags.'),
      ...(u.downloads > 0 ? [line('Downloads', u.downloads, 'Letters still arriving.')] : []),
      ...(u.other > 0 ? [line('Everything else', u.other, 'Settings, logs, and the browser engine’s own cache.')] : [])
    )
  }

  // ── Toolbar and the bulk bar ───────────────────────────────────────────────
  const small = (text: string, testid: string, onClick: () => void, tone = 'secondary'): HTMLButtonElement => {
    const b = el('button', `evm-btn evm-btn--${tone} evm-btn--sm`, text)
    b.setAttribute('data-testid', testid)
    b.addEventListener('click', onClick)
    return b
  }

  function renderToolbar(): void {
    viewActions.replaceChildren()
    let title = 'All letters'
    switch (view.kind) {
      case 'unread':
        title = 'Unread'
        break
      case 'toMe':
        title = 'To you'
        break
      case 'mine':
        title = 'Yours'
        break
      case 'unfiled':
        title = 'Unfiled'
        break
      case 'untagged':
        title = 'Untagged'
        break
      case 'unnamed':
        title = 'Unnamed senders'
        break
      case 'folder': {
        const f = folderById(view.id)
        title = f ? folderPath(f.id) : 'Folder'
        if (f) {
          viewActions.append(
            small('New folder inside', 'org-folder-new-inside', () => void newFolder(f.id)),
            small('Rename', 'org-folder-rename', () => void renameFolder(f)),
            small('Remove folder', 'org-folder-remove', () => void removeFolder(f))
          )
        }
        break
      }
      case 'tag': {
        const tag = view.tag
        title = `Tag: ${tag}`
        viewActions.append(
          small('Rename', 'org-tag-rename', () => {
            void askText('Rename tag', 'Name', tag, 'Rename').then(async (to) => {
              if (to === null) return
              if (await act({ do: 'tag-rename', from: tag, to })) view = { kind: 'all' }
            })
          }),
          small('Remove tag', 'org-tag-delete', () => {
            void deps
              .confirm(`Remove the tag “${tag}”?`, 'It is taken off every letter that carries it. No letter is deleted.', 'Remove tag')
              .then(async (ok) => {
                if (ok && (await act({ do: 'tag-delete', tag }))) view = { kind: 'all' }
              })
          })
        )
        break
      }
      case 'type':
        title = `Type: ${view.type}`
        break
      case 'sender': {
        const { scheme, key } = view
        const sample = rows.find((r) => r.authorScheme === scheme && r.authorKey === key)
        title = `From ${sample?.petname ?? deps.shortKey(scheme, key)}`
        viewActions.append(small('Name this sender…', 'org-sender-name-btn', () => nameSenderOf(sample ?? null)))
        break
      }
    }
    heading.textContent = title
    count.textContent = `${shown.length} letter${shown.length === 1 ? '' : 's'}${search.trim() ? ' found' : ''}`
    count.setAttribute('data-count', String(shown.length))
  }

  function renderBulk(): void {
    const picked = selected().map((r) => r.envelopeHash)
    bulk.replaceChildren()
    bulk.hidden = picked.length === 0 || view.kind === 'unnamed'
    if (bulk.hidden) return
    const label = el('span', 'org-bulk-n', picked.length === 1 ? '1 selected' : `${picked.length} selected`)
    label.setAttribute('data-testid', 'org-bulk-count')
    bulk.append(
      label,
      small('Move to…', 'org-bulk-move', () => moveDialog(picked)),
      small('Tag…', 'org-bulk-tag', () => tagDialog(picked)),
      small('Mark read', 'org-bulk-read', () => markRead(picked, true)),
      small('Mark unread', 'org-bulk-unread', () => markRead(picked, false)),
      small('Delete', 'org-bulk-delete', () => void deleteMany(picked), 'danger'),
      el('span', 'sh-spacer'),
      small('Clear selection', 'org-bulk-clear', () => {
        selection.clear()
        renderSelection()
      }, 'ghost')
    )
  }

  // ── Table head ─────────────────────────────────────────────────────────────
  const COLUMNS: { key: SortKey; label: string; cls: string; firstDir: 1 | -1 }[] = [
    { key: 'title', label: 'Title', cls: 'org-c-title', firstDir: 1 },
    { key: 'type', label: 'Type', cls: 'org-c-type', firstDir: 1 },
    { key: 'from', label: 'From', cls: 'org-c-from', firstDir: 1 },
    { key: 'size', label: 'Size', cls: 'org-c-size', firstDir: -1 },
    { key: 'received', label: 'Received', cls: 'org-c-received', firstDir: -1 },
    { key: 'folder', label: 'Folder', cls: 'org-c-folder', firstDir: 1 },
    { key: 'tags', label: 'Tags', cls: 'org-c-tags', firstDir: 1 }
  ]

  function renderHead(): void {
    head.replaceChildren()
    const all = el('input', 'org-check') as HTMLInputElement
    all.type = 'checkbox'
    all.setAttribute('data-testid', 'org-select-all')
    all.setAttribute('aria-label', 'Select all')
    const picked = selected().length
    all.checked = shown.length > 0 && picked === shown.length
    all.indeterminate = picked > 0 && picked < shown.length
    all.addEventListener('change', () => {
      if (all.checked) for (const r of shown) selection.add(r.envelopeHash)
      else selection.clear()
      renderSelection()
    })
    const box = el('span', 'org-c-check')
    box.append(all)
    head.append(box)
    for (const col of COLUMNS) {
      const on = sort.key === col.key
      const b = el('button', `org-sort ${col.cls}`, col.label + (on ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''))
      b.setAttribute('data-testid', `org-sort-${col.key}`)
      b.setAttribute('aria-sort', on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none')
      b.addEventListener('click', () => {
        sort = on ? { key: col.key, dir: sort.dir === 1 ? -1 : 1 } : { key: col.key, dir: col.firstDir }
        try {
          localStorage.setItem(SORT_STORE, JSON.stringify(sort))
        } catch {
          /* private mode: the order lasts for this visit */
        }
        render()
      })
      head.append(b)
    }
  }

  // ── Rows, drawn only where they are in view ────────────────────────────────
  const drawn = new Map<string, HTMLElement>()
  /** One row's height in CSS pixels. The stylesheet decides it (it scales with
   *  the window); this is only ever a measurement of that. */
  let ROW_H = 34
  function measureRow(): boolean {
    const probe = el('div', 'org-row')
    probe.style.visibility = 'hidden'
    spacer.append(probe)
    const h = probe.getBoundingClientRect().height
    probe.remove()
    if (h <= 0 || Math.abs(h - ROW_H) < 0.01) return false
    ROW_H = h
    return true
  }

  function rowNode(r: OrganizerRow, index: number): HTMLElement {
    const row = el('div', 'org-row')
    row.setAttribute('role', 'row')
    row.setAttribute('data-testid', 'org-row')
    row.setAttribute('data-hash', r.envelopeHash)
    row.setAttribute('data-index', String(index))
    row.style.top = `${index * ROW_H}px`
    if (!r.read) row.classList.add('org-row--unread')
    row.draggable = true

    const check = el('input', 'org-check') as HTMLInputElement
    check.type = 'checkbox'
    check.tabIndex = -1
    check.setAttribute('aria-label', 'Select')
    check.setAttribute('data-testid', 'org-row-check')
    const box = el('span', 'org-c-check')
    box.append(check)

    // The title is the author's wording: plain text, and visibly a claim.
    const title = el('span', 'org-c-title', r.title ?? (r.sealed ? 'Sealed letter' : `Untitled ${r.type}`))
    if (!r.title) title.classList.add('org-untitled')
    else title.title = `${r.title}\n\nWhat the letter calls itself. The author's words, not checked.`
    if (!r.read) title.prepend(el('span', 'sh-unread org-dot', '●'))
    const type = el('span', 'org-c-type')
    type.append(el('span', 'evm-badge evm-badge--neutral', r.type))
    if (r.sealed) type.append(el('span', 'evm-badge evm-badge--purple', 'sealed'))
    if (r.isFork) type.append(el('span', 'evm-badge evm-badge--danger', 'FORK'))
    const from = el('span', 'org-c-from', fromText(r))
    if (r.mine) from.classList.add('org-you')
    else if (r.petname) {
      from.classList.add('org-named')
      from.title = `${r.petname} — your name for ${deps.fullKey(r.authorScheme, r.authorKey)}`
    } else {
      from.classList.add('evm-address', 'evm-address--muted')
      from.title = deps.fullKey(r.authorScheme, r.authorKey)
    }
    const size = el('span', 'org-c-size', fmtBytes(r.size))
    const received = el('span', 'org-c-received', deps.fmtTime(r.receivedAt))
    const folder = el('span', 'org-c-folder', folderById(r.folderId)?.name ?? '')
    if (r.folderId !== null) folder.title = folderPath(r.folderId)
    const tags = el('span', 'org-c-tags')
    if (r.marking) {
      const mark = el('span', `org-chip org-chip--small org-marking org-marking--${r.marking.level}`, bannerOf(r.marking))
      mark.setAttribute('data-testid', 'org-marking')
      tags.append(mark)
    }
    for (const t of r.tags) tags.append(el('span', 'org-chip org-chip--small', t))
    row.append(box, title, type, from, size, received, folder, tags)

    check.addEventListener('click', (e) => {
      e.stopPropagation()
      if (check.checked) selection.add(r.envelopeHash)
      else selection.delete(r.envelopeHash)
      anchor = cursor = r.envelopeHash
      renderSelection()
    })
    row.addEventListener('click', (e) => pick(r.envelopeHash, e))
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      // Right-clicking outside the selection acts on that row alone, as a
      // file manager does; inside it, on everything selected.
      if (!selection.has(r.envelopeHash)) pick(r.envelopeHash, { shiftKey: false, ctrlKey: false, metaKey: false })
      void menu(selected().map((x) => x.envelopeHash))
    })
    row.addEventListener('dblclick', () => deps.openLetter(r.envelopeHash))
    row.addEventListener('dragstart', (e) => {
      // Dragging a row that is not selected drags that row alone.
      if (!selection.has(r.envelopeHash)) {
        selection.clear()
        selection.add(r.envelopeHash)
        anchor = cursor = r.envelopeHash
        renderSelection()
      }
      dragging = { letters: selected().map((x) => x.envelopeHash) }
      e.dataTransfer?.setData('text/plain', `${dragging.letters.length} letters`)
    })
    row.addEventListener('dragend', () => {
      dragging = null
    })
    return row
  }

  function paintRow(node: HTMLElement, hash: string): void {
    const on = selection.has(hash)
    node.classList.toggle('org-row--selected', on)
    node.classList.toggle('org-row--cursor', cursor === hash)
    node.setAttribute('aria-selected', String(on))
    const check = node.querySelector('.org-check') as HTMLInputElement | null
    if (check) check.checked = on
  }

  function drawWindow(): void {
    if (view.kind === 'unnamed') return
    const first = Math.max(0, Math.floor(list.scrollTop / ROW_H) - OVERSCAN)
    const last = Math.min(shown.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW_H) + OVERSCAN)
    const want = new Set<string>()
    for (let i = first; i < last; i++) want.add(shown[i].envelopeHash)
    for (const [hash, node] of drawn) {
      if (!want.has(hash)) {
        node.remove()
        drawn.delete(hash)
      }
    }
    for (let i = first; i < last; i++) {
      const r = shown[i]
      if (drawn.has(r.envelopeHash)) continue
      const node = rowNode(r, i)
      paintRow(node, r.envelopeHash)
      drawn.set(r.envelopeHash, node)
      spacer.append(node)
    }
  }
  list.addEventListener('scroll', drawWindow, { passive: true })
  new ResizeObserver(() => {
    // A resize can change the type size, and with it every row's place.
    if (measureRow()) redrawRows()
    else drawWindow()
  }).observe(list)

  function redrawRows(): void {
    for (const node of drawn.values()) node.remove()
    drawn.clear()
    measureRow()
    spacer.style.height = `${shown.length * ROW_H}px`
    drawWindow()
  }

  function reveal(hash: string): void {
    const i = shown.findIndex((r) => r.envelopeHash === hash)
    if (i < 0) return
    const top = i * ROW_H
    if (top < list.scrollTop) list.scrollTop = top
    else if (top + ROW_H > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_H - list.clientHeight
  }

  // ── Selection ──────────────────────────────────────────────────────────────
  function selectRange(to: string): void {
    const a = shown.findIndex((r) => r.envelopeHash === (anchor ?? to))
    const b = shown.findIndex((r) => r.envelopeHash === to)
    if (b < 0) return
    selection.clear()
    for (let i = Math.min(a < 0 ? b : a, b); i <= Math.max(a < 0 ? b : a, b); i++) selection.add(shown[i].envelopeHash)
  }

  function pick(hash: string, e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): void {
    if (e.shiftKey) selectRange(hash)
    else if (e.ctrlKey || e.metaKey) {
      if (selection.has(hash)) selection.delete(hash)
      else selection.add(hash)
      anchor = hash
    } else {
      selection.clear()
      selection.add(hash)
      anchor = hash
    }
    cursor = hash
    renderSelection()
  }

  function renderSelection(): void {
    for (const [hash, node] of drawn) paintRow(node, hash)
    renderBulk()
    renderHead()
    renderDetails()
    root.setAttribute('data-selected', String(selected().length))
  }

  // ── Unnamed senders ────────────────────────────────────────────────────────
  // One row an address, not one a letter: naming an address labels every
  // letter it wrote, so the address is the unit of work.
  function renderSenders(): void {
    senders.replaceChildren()
    const groups = new Map<string, { sample: OrganizerRow; letters: number; last: number }>()
    for (const r of shown) {
      const g = groups.get(senderId(r))
      if (g) {
        g.letters++
        g.last = Math.max(g.last, r.receivedAt)
      } else groups.set(senderId(r), { sample: r, letters: 1, last: r.receivedAt })
    }
    const ordered = [...groups.values()].sort((a, b) => b.letters - a.letters || b.last - a.last)
    for (const g of ordered) {
      const r = g.sample
      const row = el('div', 'org-sender')
      row.setAttribute('data-testid', 'org-sender-row')
      row.setAttribute('data-author-key', r.authorKey)
      row.setAttribute('data-letters', String(g.letters))
      const who = el('div', 'org-sender-who')
      const addr = el('span', 'evm-address', deps.fullKey(r.authorScheme, r.authorKey))
      who.append(addr)
      if (r.selfName) {
        // Their word for themselves: shown as theirs, and second.
        const claim = el('span', 'org-sender-claim', `calls themselves “${r.selfName}”`)
        claim.title = 'A name they chose. Not checked, and not your name for them.'
        who.append(claim)
      }
      const meta = el('span', 'org-sender-meta', `${g.letters} letter${g.letters === 1 ? '' : 's'} · last ${deps.fmtTime(g.last)}`)
      const show = small('Show letters', 'org-sender-show', () => setView({ kind: 'sender', scheme: r.authorScheme, key: r.authorKey }), 'ghost')
      const name = small('Name…', 'org-sender-name', () => nameSenderOf(r), 'primary')
      row.append(who, meta, show, name)
      senders.append(row)
    }
    count.textContent = `${ordered.length} address${ordered.length === 1 ? '' : 'es'}, ${shown.length} letter${shown.length === 1 ? '' : 's'}`
    count.setAttribute('data-count', String(ordered.length))
  }

  // ── Details ────────────────────────────────────────────────────────────────
  let detailsSeq = 0
  function renderDetails(): void {
    const seq = ++detailsSeq
    details.replaceChildren()
    const picked = selected()
    if (view.kind === 'unnamed') {
      details.append(
        el('h3', 'org-details-title', 'Unnamed senders'),
        el(
          'p',
          'sh-hint',
          'Addresses you have letters from and no name for. A name you give is yours alone: it is stored on this computer and shown wherever that address appears.'
        )
      )
      return
    }
    if (picked.length !== 1) {
      details.append(
        el('h3', 'org-details-title', picked.length === 0 ? 'Nothing selected' : `${picked.length} letters selected`),
        el('p', 'sh-hint', picked.length === 0 ? 'Select a letter to see what is known about it.' : `Together ${fmtBytes(picked.reduce((a, r) => a + (r.size ?? 0), 0))}.`),
        keysHelp()
      )
      return
    }
    const r = picked[0]
    details.setAttribute('data-hash', r.envelopeHash)
    const title = el('h3', 'org-details-title', r.title ?? (r.sealed ? 'Sealed letter' : `Untitled ${r.type}`))
    details.append(title)
    if (r.title) details.append(el('p', 'org-details-claim', "What the letter calls itself. The author's words, not checked."))
    const dl = el('dl', 'org-facts')
    const fact = (k: string, v: string | HTMLElement, testid?: string): void => {
      const dd = el('dd')
      if (typeof v === 'string') dd.textContent = v
      else dd.append(v)
      if (testid) dd.setAttribute('data-testid', testid)
      dl.append(el('dt', undefined, k), dd)
    }
    fact('Type', r.type + (r.sealed ? ' · sealed' : ''))
    if (r.mine) fact('From', 'you')
    else {
      fact('From', r.petname ?? 'No name yet', 'org-details-from')
      const addr = el('span', 'evm-address org-details-addr', deps.fullKey(r.authorScheme, r.authorKey))
      fact('Address', addr)
      if (r.selfName) fact('Their own name', `“${r.selfName}” (their claim)`)
    }
    fact('Size', r.size === null ? 'Not measured yet' : `${fmtBytes(r.size)} (${r.size.toLocaleString()} bytes)`, 'org-details-size')
    fact('Received', deps.fmtTime(r.receivedAt))
    fact('Dated', `${deps.fmtTime(r.created * 1000)} (the author's claim)`)
    if (r.feed) fact('Feed', `${r.feed} (the poster's claim)`)
    const via = el('span', undefined, '…')
    fact('Came by', via, 'org-details-via')
    fact('Folder', r.folderId === null ? 'None' : folderPath(r.folderId))
    const tags = el('span', 'org-chips')
    if (r.tags.length === 0) tags.textContent = 'None'
    for (const t of r.tags) tags.append(el('span', 'org-chip org-chip--small', t))
    fact('Tags', tags)
    details.append(dl)
    const actions = el('div', 'org-details-actions')
    actions.append(
      small('Open', 'org-details-open', () => deps.openLetter(r.envelopeHash), 'primary'),
      small('Send with a comment…', 'org-details-send', () => void sendDialog(r.envelopeHash)),
      small('Move to…', 'org-details-move', () => moveDialog([r.envelopeHash])),
      small('Tag…', 'org-details-tag', () => tagDialog([r.envelopeHash]))
    )
    if (!r.mine) actions.append(small(r.petname ? 'Rename sender…' : 'Name sender…', 'org-details-name', () => nameSenderOf(r)))
    details.append(actions)

    void shell
      .relayArrivals(r.envelopeHash)
      .then((arrivals) => {
        if (seq !== detailsSeq) return
        const hosts = [...new Set(arrivals.map((a) => hostOf(a.relayUrl)))]
        via.textContent = hosts.length ? hosts.join(', ') : 'Not through a relay'
      })
      .catch(() => {
        if (seq === detailsSeq) via.textContent = 'Unknown'
      })
  }

  const hostOf = (url: string): string => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }

  function keysHelp(): HTMLElement {
    const box = el('div', 'org-keys')
    box.append(el('h4', undefined, 'Keys'))
    const dl = el('dl', 'org-facts')
    const keys: [string, string][] = [
      ['↑ ↓', 'move (Shift to select a run)'],
      ['Enter', 'open'],
      ['M', 'move to a folder'],
      ['T', 'tag'],
      ['R', 'read / unread'],
      ['N', 'name the sender'],
      ['S', 'send with a comment'],
      ['Delete', 'delete'],
      ['Ctrl+A', 'select all'],
      ['/', 'search'],
      ['Esc', 'clear, then close']
    ]
    for (const [k, v] of keys) dl.append(el('dt', undefined, k), el('dd', undefined, v))
    box.append(dl)
    return box
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function render(): void {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    shown = rows.filter((r) => inView(r) && matches(r, words))
    shown.sort((a, b) => compareRows(a, b, sort, fromText, folderText))
    // A selection is of rows you can see: what a filter hides is let go.
    const visible = new Set(shown.map((r) => r.envelopeHash))
    for (const h of [...selection]) if (!visible.has(h)) selection.delete(h)
    if (cursor && !visible.has(cursor)) cursor = null
    if (anchor && !visible.has(anchor)) anchor = null

    renderRail()
    renderToolbar()
    const bySender = view.kind === 'unnamed'
    head.hidden = bySender
    list.hidden = bySender
    senders.hidden = !bySender
    if (bySender) renderSenders()
    else redrawRows()
    empty.hidden = shown.length > 0
    empty.textContent = rows.length === 0 ? 'No letters yet.' : search.trim() ? 'Nothing matches that search here.' : bySender ? 'Every sender has a name.' : 'Nothing here.'
    renderSelection()
    root.setAttribute('data-rows', String(shown.length))
    root.setAttribute('data-sort', `${sort.key}:${sort.dir === 1 ? 'asc' : 'desc'}`)
  }

  let loadSeq = 0
  async function load(): Promise<void> {
    const seq = ++loadSeq
    const [r, f] = await Promise.all([shell.organizerRows(), shell.folders()])
    if (seq !== loadSeq) return
    rows = r
    folders = f
    if (view.kind === 'folder' && !folderById(view.id)) view = { kind: 'all' }
    const top = list.scrollTop
    render()
    list.scrollTop = top
    root.setAttribute('data-loaded', String(seq))
    void loadStorage()
  }

  // ── Keyboard ───────────────────────────────────────────────────────────────
  function step(delta: number, extend: boolean): void {
    if (shown.length === 0 || view.kind === 'unnamed') return
    const at = cursor ? shown.findIndex((r) => r.envelopeHash === cursor) : -1
    const next = Math.max(0, Math.min(shown.length - 1, at < 0 ? (delta > 0 ? 0 : shown.length - 1) : at + delta))
    const hash = shown[next].envelopeHash
    if (extend) {
      if (!anchor) anchor = cursor ?? hash
      selectRange(hash)
    } else {
      selection.clear()
      selection.add(hash)
      anchor = hash
    }
    cursor = hash
    reveal(hash)
    drawWindow()
    renderSelection()
  }

  root.addEventListener('keydown', (e) => {
    if (!isOpen || dialogOpen()) return
    const typing = e.target instanceof HTMLInputElement && e.target.type !== 'checkbox'
    if (typing) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (searchBox.value) {
          searchBox.value = ''
          search = ''
          render()
        }
        root.focus()
      } else if (e.key === 'ArrowDown' && e.target === searchBox) {
        e.preventDefault()
        root.focus()
        step(1, false)
      }
      return
    }
    const picked = selected().map((r) => r.envelopeHash)
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
    let handled = true
    if (key === 'ArrowDown' || (key === 'j' && !mod)) step(1, e.shiftKey)
    else if (key === 'ArrowUp' || (key === 'k' && !mod)) step(-1, e.shiftKey)
    else if (key === 'PageDown') step(Math.max(1, Math.floor(list.clientHeight / ROW_H) - 1), e.shiftKey)
    else if (key === 'PageUp') step(-Math.max(1, Math.floor(list.clientHeight / ROW_H) - 1), e.shiftKey)
    else if (key === 'Home') step(-shown.length, e.shiftKey)
    else if (key === 'End') step(shown.length, e.shiftKey)
    else if (key === 'a' && mod) {
      for (const r of shown) selection.add(r.envelopeHash)
      renderSelection()
    } else if (mod || e.altKey) handled = false
    else if (key === 'Enter') {
      if (cursor) deps.openLetter(cursor)
    } else if (key === 'm') moveDialog(picked)
    else if (key === 't') tagDialog(picked)
    else if (key === 'r') {
      const anyUnread = selected().some((r) => !r.read)
      markRead(picked, anyUnread)
    } else if (key === 's') {
      if (cursor) void sendDialog(cursor)
    } else if (key === 'n') nameSenderOf(byHash(cursor))
    else if (key === 'Delete' || key === 'Backspace') void deleteMany(picked)
    else if (key === '/') searchBox.focus()
    else if (key === 'Escape') {
      if (selection.size > 0) {
        selection.clear()
        renderSelection()
      } else close()
    } else handled = false
    if (handled) e.preventDefault()
  })

  let searchTimer: ReturnType<typeof setTimeout> | null = null
  searchBox.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      search = searchBox.value
      list.scrollTop = 0
      render()
    }, 120)
  })
  closeBtn.addEventListener('click', () => close())
  rulesBtn.addEventListener('click', () => void rulesDialog())

  // ── Open, close, refresh ───────────────────────────────────────────────────
  function close(): void {
    if (!isOpen) return
    isOpen = false
    root.hidden = true
    deps.setVisible(false)
    shell.overlay(-1)
  }

  let pending: ReturnType<typeof setTimeout> | null = null
  function refresh(): void {
    if (!isOpen) return
    if (pending) clearTimeout(pending)
    pending = setTimeout(() => {
      pending = null
      void load()
    }, 150)
  }

  return {
    root,
    async open(at) {
      if (at) view = at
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
    refresh,
    isOpen: () => isOpen,
    menu,
    send: sendDialog
  }
}
