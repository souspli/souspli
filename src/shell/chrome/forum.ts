// ── The community forum, as a page ───────────────────────────────────────────
//
// A Hacker News-shaped view of the one community forum: a ranked front page,
// newest, an item page with nested comments, and a submit form. It takes the
// whole window below the omnibar, and while it is up the cage views are
// hidden (shell.overlay), so everything here is trusted chrome.
//
// What crosses in from letters is text only: titles and bodies arrive already
// sanitized by main (title.ts) and are set with textContent, never markup.
// Names are the author's own choice and are shown as such, with the key one
// hover away, and beside the name when somebody else goes by the same one. A post's link is opened by main, from the post, never from a URL
// held here.

export interface ForumRow {
  envelopeHash: string
  type: string
  title: string | null
  url: string | null
  domain: string | null
  text: string | null
  /** A letter passed on with a note: the one it is about, by the poster's word. */
  about?: { hash: string; title: string | null; type: string | null; size: number | null; held: boolean }
  points: number
  voted: boolean
  authorKey: string
  name: string | null
  /** Somebody else in the forum goes by this name, or near enough. */
  nameShared?: boolean
  isMe: boolean
  firstSeen: number
  comments?: number
  verdict: { verdict: string; byName?: string; by?: string; why?: string } | null
  parent?: string
  depth?: number
  /** You blocked its author or hid it, and somebody answered it: an empty place. */
  gone?: 'blocked' | 'hidden' | null
  /** It says something on the list of offensive words, and the filter is on. */
  filtered?: boolean
}

interface ForumStateOut {
  joined?: string | null
  forumName?: string | null
  name?: string | null
  error?: string
  /** Every forum on this page, for the switcher. */
  forums?: { root: string; name: string | null }[]
}

export interface ForumApi {
  /** Show another of the forums on this page. Absent on a host with only one. */
  forumSwitch?(root: string): Promise<Record<string, unknown>>
  /** Fetch a post that a relay only named. Absent where nothing can be fetched. */
  fetchOffer?(envelopeHash: string): Promise<Record<string, unknown>>
  /** Open the letter a shared note is about, fetching it first if it is not here. Absent where that cannot be done. */
  openAbout?(envelopeHash: string): Promise<{ open?: string; fetching?: boolean; error?: string }>
  forumState(): Promise<Record<string, unknown>>
  forumJoin(name: string): Promise<Record<string, unknown>>
  forumFront(sort: 'top' | 'new'): Promise<Record<string, unknown>>
  forumItem(envelopeHash: string): Promise<Record<string, unknown>>
  forumSubmit(input: Record<string, unknown>): Promise<Record<string, unknown>>
  forumOpenLink(envelopeHash: string): Promise<boolean>
  vote(envelopeHash: string, dir: 1 | -1 | 0): Promise<Record<string, unknown>>
  overlay(delta: number): void
}

/** A post a relay named that is not here yet (forumFront's `waiting`). */
interface Waiting {
  envelopeHash: string
  type: string
  title: string | null
  size: number | null
  state: 'offered' | 'fetching' | 'failed'
  reason: string
}

/** "1.4 MB": decimal units, as file managers show them. */
function sizeText(n: number): string {
  if (n < 1000) return `${n} B`
  const units = ['kB', 'MB', 'GB', 'TB']
  let v = n
  let u = -1
  do {
    v /= 1000
    u++
  } while (v >= 1000 && u < units.length - 1)
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`
}

export interface ForumDeps {
  /** Start writing a letter of another kind into this forum (an article, a
   *  set of photos), in the host's own editor. Leaves the forum page. Without
   *  it, the submit page offers the short post alone. */
  compose?(starterKey: string): void
  shell: ForumApi
  /** Hide the rest of the layout while the page is up, and bring it back. */
  setVisible(on: boolean): void
  /** Open a letter in the sealed view (leaves the forum page). Without it, no
   *  row offers to. */
  openLetter?(envelopeHash: string): void
  /** What else can be done about a letter: report somebody else's or block
   *  them, delete your own.
   *  Without it, no row offers to. */
  more?(row: ForumRow): void
  /** The person went somewhere within the page: what a Back button needs. */
  onRoute?(route: ForumRoute): void
  notify(msg: string, tone: 'success' | 'danger' | 'neutral'): void
  shortKey(key: string): string
  fullKey(key: string): string
  /** The forums this person is in, and the way into another. With it, the
   *  bar offers "forums"; the phone has its own place for this, under You. */
  forums?(): void
  /** First run waits on the join card: called once it is settled, with
   *  whether the person joined (false: they chose Not now). */
  onJoinSettled?(joined: boolean): void
}

export type ForumRoute = { page: 'top' } | { page: 'new' } | { page: 'item'; hash: string } | { page: 'submit' }

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

/** "3 hours ago", the way HN says it. */
export function ago(then: number, now: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000))
  const unit = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'} ago`
  if (s < 60) return 'just now'
  if (s < 3600) return unit(Math.floor(s / 60), 'minute')
  if (s < 86400) return unit(Math.floor(s / 3600), 'hour')
  if (s < 86400 * 30) return unit(Math.floor(s / 86400), 'day')
  if (s < 86400 * 365) return unit(Math.floor(s / (86400 * 30)), 'month')
  return unit(Math.floor(s / (86400 * 365)), 'year')
}

export function createForumPage(deps: ForumDeps): { root: HTMLElement; open(route?: ForumRoute): Promise<void>; close(): void; refresh(): void; isOpen(): boolean } {
  const { shell } = deps
  const root = el('section', 'hn-page')
  root.setAttribute('data-testid', 'forum-page')
  root.hidden = true
  const bar = el('div', 'hn-bar')
  const body = el('div', 'hn-body')
  root.append(bar, body)

  let route: ForumRoute = { page: 'top' }
  let open = false
  let state: ForumStateOut = {}
  let stale = false

  const link = (text: string, onClick: () => void, testid?: string): HTMLAnchorElement => {
    const a = el('a', 'hn-link', text)
    a.href = '#'
    if (testid) a.setAttribute('data-testid', testid)
    a.addEventListener('click', (e) => {
      e.preventDefault()
      onClick()
    })
    return a
  }

  const who = (r: ForumRow): HTMLElement => {
    const span = el('span', r.name ? 'hn-user' : 'hn-user hn-user--key', r.name ?? deps.shortKey(r.authorKey))
    span.title = `${r.name ? 'A name they chose for themselves, not verified.\n' : ''}${deps.fullKey(r.authorKey)}`
    if (r.isMe) span.classList.add('hn-user--me')
    if (!r.name || !r.nameShared) return span
    const both = el('span')
    const key = el('span', 'hn-user hn-user--key', deps.shortKey(r.authorKey))
    key.setAttribute('data-testid', 'forum-name-key')
    key.title = `More than one person here uses this name.\n${deps.fullKey(r.authorKey)}`
    both.append(span, document.createTextNode(' '), key)
    return both
  }

  const go = (next: ForumRoute): void => {
    route = next
    deps.onRoute?.(next)
    void render()
  }

  function renderBar(): void {
    bar.replaceChildren()
    const brand = el('span', 'hn-brand', state.forumName || 'Forum')
    brand.addEventListener('click', () => go({ page: 'top' }))
    bar.append(brand)
    // More than one forum on this page: pick which, here, without a dialog.
    const mine = (Array.isArray(state.forums) ? state.forums : []) as { root: string; name: string | null }[]
    if (mine.length > 1 && shell.forumSwitch) {
      const pick = el('select', 'hn-switch') as HTMLSelectElement
      pick.setAttribute('data-testid', 'forum-switch')
      pick.setAttribute('aria-label', 'Which forum to show')
      for (const f of mine) {
        const o = el('option', '', f.name ?? 'A forum with no name') as HTMLOptionElement
        // Two of one name are told apart by the start of what names them for certain.
        if (mine.filter((x) => x.name === f.name).length > 1) o.textContent += ` · ${f.root.slice(0, 6)}`
        o.value = f.root
        pick.append(o)
      }
      pick.value = String(state.joined)
      pick.addEventListener('change', async () => {
        await shell.forumSwitch?.(pick.value)
        go({ page: 'top' })
      })
      bar.append(pick)
    }
    if (state.joined) {
      const nav = el('span', 'hn-nav')
      nav.append(
        link('new', () => go({ page: 'new' }), 'forum-nav-new'),
        document.createTextNode(' | '),
        link('submit', () => go({ page: 'submit' }), 'forum-nav-submit')
      )
      bar.append(nav)
    }
    bar.append(el('span', 'hn-spacer'))
    if (deps.forums) bar.append(link('forums', () => deps.forums?.(), 'forum-nav-forums'), document.createTextNode(' '))
    if (stale) bar.append(link('↻ new activity', () => { stale = false; void render() }, 'forum-stale'))
    if (state.name) bar.append(el('span', 'hn-me', state.name))
  }

  // ── Pages ──────────────────────────────────────────────────────────────────

  function joinPage(): HTMLElement {
    const box = el('div', 'hn-join')
    box.setAttribute('data-testid', 'forum-join-card')
    const name = el('input', 'hn-input')
    name.placeholder = 'a name people will see'
    name.maxLength = 32
    name.setAttribute('data-testid', 'forum-join-name')
    const btn = el('button', 'hn-button', `Join ${state.forumName || 'the forum'}`)
    btn.setAttribute('data-testid', 'forum-join-go')
    const err = el('div', 'hn-error')
    const submit = async (): Promise<void> => {
      if (!name.value.trim()) {
        err.textContent = 'Choose a name first.'
        return
      }
      btn.disabled = true
      const r = await shell.forumJoin(name.value)
      btn.disabled = false
      if (typeof r.error === 'string') {
        err.textContent = r.error
        return
      }
      state = r as ForumStateOut
      go({ page: 'top' })
      deps.onJoinSettled?.(true)
    }
    btn.addEventListener('click', () => void submit())
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void submit()
    })
    box.append(
      el('h2', undefined, `Join ${state.forumName || 'the community forum'}`),
      el('p', undefined, 'Post, comment and upvote with everyone else using Souspli.'),
      el('label', 'hn-label', 'Your name'),
      name,
      el(
        'p',
        'hn-cost',
        'Joining connects to the project’s relay, which learns your IP address. Your name, posts, comments and upvotes are public, signed by your key, and cannot be unsaid. After this, posting and voting go out without asking again.'
      ),
      btn,
      link('Not now', () => deps.onJoinSettled?.(false), 'forum-join-later'),
      err
    )
    setTimeout(() => name.focus(), 0)
    return box
  }

  function voteArrow(r: ForumRow, after: () => void): HTMLElement {
    const cell = el('span', 'hn-vote')
    if (r.isMe || r.voted) return cell // HN: nothing to press on your own, or once pressed
    const up = el('a', 'hn-arrow', '▲')
    up.href = '#'
    up.title = 'upvote'
    up.setAttribute('data-testid', 'forum-upvote')
    up.addEventListener('click', async (e) => {
      e.preventDefault()
      const res = await shell.vote(r.envelopeHash, 1)
      if (typeof res.error === 'string') deps.notify(res.error, 'danger')
      after()
    })
    cell.append(up)
    return cell
  }

  /** The way to `more`. */
  function moreLink(r: ForumRow): HTMLElement[] {
    const { more } = deps
    if (!more) return []
    const a = link('⋯', () => more(r), 'forum-more')
    a.classList.add('hn-more')
    a.setAttribute('aria-label', r.isMe ? 'Delete' : 'Report or block')
    return [a]
  }

  function subtext(r: ForumRow, now: number, opts: { comments: boolean }): HTMLElement {
    const sub = el('div', 'hn-sub')
    sub.append(
      el('span', 'hn-points', `${r.points} point${r.points === 1 ? '' : 's'}`),
      document.createTextNode(' by '),
      who(r),
      document.createTextNode(` ${ago(r.firstSeen, now)}`)
    )
    if (r.voted) {
      sub.append(
        document.createTextNode(' | '),
        link('unvote', async () => {
          const res = await shell.vote(r.envelopeHash, 0)
          if (typeof res.error === 'string') deps.notify(res.error, 'danger')
          void render()
        }, 'forum-unvote')
      )
    }
    if (opts.comments) {
      const n = r.comments ?? 0
      sub.append(document.createTextNode(' | '), link(n === 0 ? 'discuss' : `${n} comment${n === 1 ? '' : 's'}`, () => go({ page: 'item', hash: r.envelopeHash }), 'forum-comments'))
    }
    const { openLetter } = deps
    if (openLetter) sub.append(document.createTextNode(' | '), link('letter', () => openLetter(r.envelopeHash), 'forum-open-letter'))
    sub.append(...moreLink(r))
    return sub
  }

  function titleLine(r: ForumRow): HTMLElement {
    const line = el('span', 'hn-titleline')
    const t = link(r.title || '(untitled)', () => {
      if (r.url) void shell.forumOpenLink(r.envelopeHash)
      else go({ page: 'item', hash: r.envelopeHash })
    }, 'forum-title')
    if (r.url) t.title = r.url
    line.append(t)
    if (r.domain) line.append(el('span', 'hn-domain', ` (${r.domain})`))
    if (r.type !== 'post' && r.type !== 'comment') line.append(el('span', 'hn-type', ` [${r.type}]`))
    return line
  }

  /** What somebody chose to see, kept so that a live update does not fold it
   *  again under their eyes. */
  const unfolded = new Set<string>()

  /** A moderator's hide folds the row, with who and why, one click from shown.
   *  So does the word filter. */
  function folded(r: ForumRow, show: () => void): HTMLElement | null {
    const judged = r.verdict?.verdict === 'hide' ? r.verdict : null
    if ((!judged && !r.filtered) || unfolded.has(r.envelopeHash)) return null
    const f = el('div', 'hn-folded')
    f.append(
      document.createTextNode(judged ? `[hidden by ${judged.byName || 'a moderator'}${judged.why ? `: ${judged.why}` : ''}] ` : '[may be offensive] '),
      link('show', () => {
        unfolded.add(r.envelopeHash)
        show()
      }, 'forum-unfold')
    )
    return f
  }

  async function listPage(sort: 'top' | 'new'): Promise<HTMLElement> {
    const res = (await shell.forumFront(sort)) as { rows?: ForumRow[]; now?: number; error?: string }
    const list = el('ol', 'hn-list')
    list.setAttribute('data-testid', 'forum-list')
    const now = res.now ?? Date.now()
    const rows = res.rows ?? []
    const waiting = waitingList((res as { waiting?: Waiting[] }).waiting ?? [])
    if (rows.length === 0) {
      const empty = el('div', 'hn-empty')
      empty.append(document.createTextNode('Nothing here yet. '), link('Be the first to post.', () => go({ page: 'submit' })))
      if (!waiting) return empty
      const both = el('div')
      both.append(empty, waiting)
      return both
    }
    rows.forEach((r, i) => {
      const li = el('li', 'hn-row')
      li.setAttribute('data-testid', 'forum-row')
      li.dataset.hash = r.envelopeHash
      const paint = (): void => {
        li.replaceChildren(el('span', 'hn-rank', `${i + 1}.`))
        const hidden = folded(r, paint)
        if (hidden) {
          // Reporting it should not mean having to read it.
          li.append(hidden, ...moreLink(r))
          return
        }
        const main = el('div', 'hn-main')
        main.append(titleLine(r), subtext(r, now, { comments: true }))
        li.append(voteArrow(r, () => void render()), main)
      }
      paint()
      list.append(li)
    })
    if (!waiting) return list
    const both = el('div')
    both.append(list, waiting)
    return both
  }

  /** Posts named by a relay and not here yet: too big to travel in a relay
   *  event, so they wait to be fetched. What is shown is their poster's word
   *  for them (a name, a size), and a way to fetch each where the host can. */
  function waitingList(waiting: Waiting[]): HTMLElement | null {
    if (waiting.length === 0) return null
    const box = el('div', 'hn-waiting')
    box.setAttribute('data-testid', 'forum-waiting')
    box.append(el('div', 'hn-waiting-head', waiting.length === 1 ? '1 post not fetched yet' : `${waiting.length} posts not fetched yet`))
    for (const w of waiting) {
      const row = el('div', 'hn-waiting-row')
      row.setAttribute('data-testid', 'forum-waiting-row')
      row.dataset.hash = w.envelopeHash
      row.dataset.state = w.state
      const what = el('span', 'hn-title', w.title ?? `A ${w.type} with no name given`)
      const facts = el('span', 'hn-sub', ` [${w.type}] ${w.size ? sizeText(w.size) : 'size not given'}`)
      row.append(what, facts)
      if (w.state === 'fetching') row.append(el('span', 'hn-sub', ' · fetching…'))
      else if (shell.fetchOffer) {
        if (w.state === 'failed') row.append(el('span', 'hn-sub', ` · not fetched: ${w.reason || 'it failed'}`))
        row.append(
          document.createTextNode(' '),
          link(
            w.state === 'failed' ? 'try again' : 'fetch',
            async () => {
              const r = await shell.fetchOffer?.(w.envelopeHash)
              if (r && typeof r.error === 'string') deps.notify(`Not fetched: ${r.error}`, 'danger')
              void render()
            },
            'forum-waiting-fetch'
          )
        )
      }
      box.append(row)
    }
    return box
  }

  function replyBox(replyTo: string, label: string, onDone: () => void, testid: string): HTMLElement {
    const box = el('div', 'hn-reply')
    const ta = el('textarea', 'hn-textarea')
    ta.setAttribute('data-testid', `${testid}-text`)
    const btn = el('button', 'hn-button', label)
    btn.setAttribute('data-testid', `${testid}-go`)
    btn.addEventListener('click', async () => {
      if (!ta.value.trim()) return
      btn.disabled = true
      const r = await shell.forumSubmit({ kind: 'comment', replyTo, body: ta.value })
      btn.disabled = false
      if (typeof r.error === 'string') {
        deps.notify(r.error, 'danger')
        return
      }
      ta.value = ''
      onDone()
    })
    box.append(ta, btn)
    return box
  }

  /** Under a shared note: the letter it is about, as its poster describes it,
   *  and the way to it. Open if it is here; fetch (a press, whatever its size)
   *  if it is not and the host can. */
  function aboutLine(s: ForumRow): HTMLElement {
    const f = s.about!
    const line = el('div', 'hn-about')
    line.setAttribute('data-testid', 'forum-about')
    line.append(el('span', 'hn-sub', 'about: '), el('span', 'hn-title', f.title ?? 'a letter with no name given'))
    line.append(el('span', 'hn-sub', ` [${f.type ?? 'letter'}]${f.size ? ` ${sizeText(f.size)}` : ''} `))
    if (f.held && deps.openLetter) line.append(link('open', () => deps.openLetter?.(f.hash), 'forum-about-open'))
    else if (!f.held && shell.openAbout) {
      line.append(
        link(
          'fetch',
          async () => {
            const r = await shell.openAbout?.(s.envelopeHash)
            if (r?.open) deps.openLetter?.(r.open)
            else if (r?.fetching) deps.notify('Fetching it. It will open from here once it has arrived.', 'neutral')
            else deps.notify(r?.error ?? 'That did not work.', 'danger')
          },
          'forum-about-fetch'
        )
      )
    } else if (!f.held) line.append(el('span', 'hn-sub', 'not here'))
    return line
  }

  async function itemPage(hash: string): Promise<HTMLElement> {
    const res = (await shell.forumItem(hash)) as { story?: ForumRow; comments?: ForumRow[]; now?: number; error?: string }
    const page = el('div', 'hn-item')
    if (!res.story) {
      page.append(el('div', 'hn-empty', res.error ?? 'Not found.'))
      return page
    }
    const now = res.now ?? Date.now()
    const s = res.story
    const head = el('div', 'hn-row hn-story')
    head.setAttribute('data-testid', 'forum-story')
    const main = el('div', 'hn-main')
    main.append(titleLine(s), subtext(s, now, { comments: false }))
    head.append(voteArrow(s, () => void render()), main)
    page.append(head)
    if (s.text) {
      const t = el('div', 'hn-text', s.text)
      t.setAttribute('data-testid', 'forum-story-text')
      page.append(t)
    }
    if (s.about) page.append(aboutLine(s))
    page.append(replyBox(s.envelopeHash, 'add comment', () => void render(), 'forum-comment'))

    // Nested comments, in thread order, each indented by its depth. [–]
    // collapses a comment and everything under it.
    const tree = el('div', 'hn-comments')
    tree.setAttribute('data-testid', 'forum-thread')
    const comments = res.comments ?? []
    const childrenOf = new Map<string, ForumRow[]>()
    for (const c of comments) {
      const list = childrenOf.get(c.parent ?? '') ?? []
      list.push(c)
      childrenOf.set(c.parent ?? '', list)
    }
    const draw = (parent: string, into: HTMLElement): void => {
      for (const c of childrenOf.get(parent) ?? []) {
        const wrap = el('div', 'hn-comment')
        wrap.setAttribute('data-testid', 'forum-comment')
        wrap.dataset.hash = c.envelopeHash
        wrap.style.marginLeft = `${Math.min((c.depth ?? 1) - 1, 10) * 24}px`
        const head2 = el('div', 'hn-chead')
        const kids = el('div', 'hn-kids')
        if (c.gone) {
          wrap.append(el('div', 'hn-folded', c.gone === 'blocked' ? '[from someone you blocked]' : '[a comment you hid]'))
          into.append(wrap, kids)
          draw(c.envelopeHash, kids)
          continue
        }
        const toggle = el('a', 'hn-toggle', '[–]')
        toggle.href = '#'
        const content = el('div', 'hn-ccontent')
        toggle.addEventListener('click', (e) => {
          e.preventDefault()
          const shut = !content.hidden
          content.hidden = shut
          kids.hidden = shut
          toggle.textContent = shut ? `[+${countUnder(c.envelopeHash) + 1}]` : '[–]'
        })
        head2.append(voteArrow(c, () => void render()), who(c), document.createTextNode(` ${ago(c.firstSeen, now)} `))
        if (c.voted) head2.append(link('unvote', async () => { await shell.vote(c.envelopeHash, 0); void render() }, 'forum-unvote'), document.createTextNode(' '))
        head2.append(toggle, ...moreLink(c))
        const hidden = folded(c, () => {
          hidden?.remove()
          content.hidden = false
        })
        const text = el('div', 'hn-text', c.text ?? '')
        text.setAttribute('data-testid', 'forum-comment-body')
        const actions = el('div', 'hn-actions')
        let open = false
        actions.append(link('reply', () => {
          if (open) return
          open = true
          actions.append(replyBox(c.envelopeHash, 'reply', () => void render(), 'forum-reply'))
        }, 'forum-reply-open'))
        content.append(text, actions)
        if (hidden) content.hidden = true
        wrap.append(head2, ...(hidden ? [hidden] : []), content)
        into.append(wrap, kids)
        draw(c.envelopeHash, kids)
      }
    }
    const countUnder = (h: string): number => (childrenOf.get(h) ?? []).reduce((n, k) => n + 1 + countUnder(k.envelopeHash), 0)
    draw(s.envelopeHash, tree)
    page.append(tree)
    return page
  }

  function submitPage(): HTMLElement {
    const form = el('div', 'hn-submit')
    form.setAttribute('data-testid', 'forum-submit')
    const title = el('input', 'hn-input')
    title.maxLength = 80
    title.setAttribute('data-testid', 'forum-submit-title')
    const url = el('input', 'hn-input')
    url.placeholder = 'https://…'
    url.setAttribute('data-testid', 'forum-submit-url')
    const text = el('textarea', 'hn-textarea')
    text.setAttribute('data-testid', 'forum-submit-text')
    const btn = el('button', 'hn-button', 'submit')
    btn.setAttribute('data-testid', 'forum-submit-go')
    const err = el('div', 'hn-error')
    btn.addEventListener('click', async () => {
      btn.disabled = true
      const r = await shell.forumSubmit({ kind: 'post', title: title.value, url: url.value, text: text.value })
      btn.disabled = false
      if (typeof r.error === 'string') {
        err.textContent = r.error
        return
      }
      go({ page: 'new' })
    })
    if (deps.compose) {
      // The short post below is a title, a link and some words. Anything with
      // pictures or video in it is a letter of its own kind, written in the
      // editor and posted here when it is published.
      const more = el('p', 'hn-cost')
      more.setAttribute('data-testid', 'forum-submit-rich')
      more.append(
        document.createTextNode('With pictures or video: '),
        link('write an article', () => deps.compose?.('starter:article'), 'forum-submit-article'),
        document.createTextNode(' | '),
        link('post photos', () => deps.compose?.('starter:poster'), 'forum-submit-photos'),
        document.createTextNode('. Or a short post:')
      )
      form.append(more)
    }
    form.append(
      el('label', 'hn-label', 'title'), title,
      el('label', 'hn-label', 'url'), url,
      el('label', 'hn-label', 'text'), text,
      el('p', 'hn-cost', 'Leave url blank to start a discussion. Your post is signed by you and public.'),
      btn, err
    )
    setTimeout(() => title.focus(), 0)
    return form
  }

  // ── Rendering ──────────────────────────────────────────────────────────────

  const typing = (): boolean =>
    [...root.querySelectorAll('textarea, input')].some((f) => (f as HTMLInputElement).value.trim() !== '')

  let rendering = 0
  /** `background`: a live update nobody asked for. It may not replace a page
   *  someone has started typing into -- checked again just before the swap,
   *  because typing can start while the new page is still being fetched. */
  async function render(opts: { background?: boolean } = {}): Promise<void> {
    const mine = ++rendering
    if (!opts.background) stale = false
    state = (await shell.forumState()) as ForumStateOut
    let content: HTMLElement
    if (!state.joined) content = joinPage()
    else if (route.page === 'item') content = await itemPage(route.hash)
    else if (route.page === 'submit') content = submitPage()
    else content = await listPage(route.page)
    if (mine !== rendering) return // a newer render started while this one awaited
    if (opts.background && typing()) {
      stale = true
      renderBar()
      return
    }
    stale = false
    renderBar()
    body.replaceChildren(content)
    root.dataset.page = state.joined ? route.page : 'join'
    body.scrollTop = route.page === 'item' ? body.scrollTop : 0
  }

  /** Live updates repaint, unless someone is mid-sentence: then the bar says
   *  there is news and waits to be asked. */
  let pending: ReturnType<typeof setTimeout> | null = null
  function refresh(): void {
    if (!open) return
    if (pending) clearTimeout(pending)
    pending = setTimeout(() => {
      pending = null
      if (typing()) {
        stale = true
        renderBar()
      } else void render({ background: true })
    }, 400)
  }

  return {
    root,
    async open(next?: ForumRoute) {
      if (next) route = next
      if (!open) {
        open = true
        root.hidden = false
        deps.setVisible(true)
        shell.overlay(1)
      }
      await render()
    },
    close() {
      if (!open) return
      open = false
      root.hidden = true
      deps.setVisible(false)
      shell.overlay(-1)
    },
    refresh,
    isOpen: () => open
  }
}
