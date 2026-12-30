import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── The organizer page ───────────────────────────────────────────────────────
// The feed shows the newest 200 letters in a narrow column, by arrival and no
// other way. With hundreds delivered that is not enough to work with, so the
// same library has a second view: every letter in one table that takes the
// window, to sort, search, select many, file, tag and clear out -- and a list
// of the addresses nobody has put a name to yet.

const enc = new TextEncoder()
const page = (words: string): Uint8Array => enc.encode(`<!doctype html><title>t</title><p>${words}</p>`)

let shell: ShellHandle
test.beforeEach(async () => {
  shell = await launchShell()
})
test.afterEach(async () => {
  await shell?.close()
})

async function chromeEval<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

async function poll<T>(fn: () => Promise<T>, pred: (v: T) => boolean, what = ''): Promise<T> {
  const deadline = Date.now() + 20_000
  for (;;) {
    let v: T | undefined
    try {
      v = await fn()
      if (pred(v)) return v
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) throw new Error(`poll timed out${what ? ` waiting for ${what}` : ''}: ${JSON.stringify(v)}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** A picture of the chrome, kept only when ORGANIZER_SHOTS names a directory:
 *  a table is something to look at, and a passing test has never seen one. */
async function shot(name: string): Promise<void> {
  const dir = process.env.ORGANIZER_SHOTS
  if (!dir) return
  // Let the page settle and paint: a picture taken mid-refresh shows neither state.
  await new Promise((r) => setTimeout(r, 500))
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.png`), Buffer.from(png, 'base64'))
}

type Signer = ReturnType<typeof ethSigner>
const someone = (): Signer => ethSigner(secp256k1.utils.randomSecretKey())

async function letter(signer: Signer, title: string, opts: { type?: string; bytes?: number } = {}): Promise<{ hash: string; key: string }> {
  const bundle = await buildBundle(signer, {
    type: opts.type ?? 'article',
    program: page('an article'),
    args: new Map([['title', title]]),
    ...(opts.bytes ? { attachments: { 'a.bin': new Uint8Array(opts.bytes) } } : {})
  })
  const outcome = await shell.ingest(bundle)
  expect(outcome.status).toBe('valid')
  return { hash: outcome.envelopeHash as string, key: (outcome.author as { k: string }).k }
}

const Q = (testid: string): string => `document.querySelector('[data-testid="${testid}"]')`
const click = (testid: string): Promise<void> => chromeEval(`${Q(testid)}.click()`)
const page$ = (attr: string): Promise<string | null> => chromeEval(`${Q('organizer-page')}.getAttribute('${attr}')`)
const rowCount = (): Promise<number> => page$('data-rows').then(Number)
const drawnTitles = (): Promise<string[]> =>
  chromeEval(
    `[...document.querySelectorAll('[data-testid="org-row"]')]
       .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
       .map((r) => r.querySelector('.org-c-title').textContent.replace('●', ''))`
  )
const key = (k: string, mods: { shift?: boolean; ctrl?: boolean } = {}): Promise<void> =>
  chromeEval(
    `${Q('organizer-page')}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true, shiftKey: ${!!mods.shift}, ctrlKey: ${!!mods.ctrl} }))`
  )
const clickRow = (hash: string, mods: { shift?: boolean; ctrl?: boolean } = {}): Promise<void> =>
  chromeEval(
    `document.querySelector('[data-testid="org-row"][data-hash="${hash}"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: ${!!mods.shift}, ctrlKey: ${!!mods.ctrl} }))`
  )
const selectedCount = (): Promise<number> => page$('data-selected').then(Number)

async function openOrganizer(): Promise<void> {
  // For looking at it: ORGANIZER_SIZE=2400x1300 sizes the window first.
  const size = /^(\d+)x(\d+)$/.exec(process.env.ORGANIZER_SIZE ?? '')
  if (size) {
    await shell.app.evaluate((electron, [w, h]) => electron.BaseWindow.getAllWindows()[0]?.setSize(w, h), [Number(size[1]), Number(size[2])])
    await new Promise((r) => setTimeout(r, 300))
  }
  const before = await page$('data-loaded')
  await click('organizer-open')
  await poll(() => page$('data-loaded'), (v) => v !== null && v !== before, 'the organizer to load')
}

/** Wait for the page to have reloaded after a change made behind its back. */
async function settled(pred: () => Promise<boolean>, what: string): Promise<void> {
  await poll(pred, (v) => v, what)
}

test('lists every letter, draws only those in view, and sorts by any column', async () => {
  // Admitting a couple of hundred letters one at a time is slow on a loaded
  // runner; the count has to pass the feed's 200, so the time is allowed for.
  test.setTimeout(180_000)
  const signer = someone()
  await letter(signer, 'Zebra crossing', { bytes: 40_000 })
  await letter(signer, 'apple pie', { bytes: 900_000 })
  await letter(signer, 'Mango', { type: 'memo' })
  for (let i = 0; i < 205; i++) await letter(signer, `filler ${String(i).padStart(3, '0')}`)
  await openOrganizer()

  expect(await rowCount(), 'all of them, not the feed page of 200').toBe(208)
  expect(await chromeEval<string>(`${Q('org-count')}.textContent`)).toBe('208 letters')
  const drawn = await chromeEval<number>(`document.querySelectorAll('[data-testid="org-row"]').length`)
  expect(drawn, 'only the rows in view are in the page').toBeLessThan(120)
  expect(drawn).toBeGreaterThan(5)
  await shot('01-all')

  // Newest first until asked otherwise.
  expect((await drawnTitles())[0]).toBe('filler 204')

  await click('org-sort-size')
  expect(await page$('data-sort')).toBe('size:desc')
  expect((await drawnTitles()).slice(0, 2), 'biggest first').toEqual(['apple pie', 'Zebra crossing'])
  await click('org-sort-size')
  expect(await page$('data-sort')).toBe('size:asc')
  expect((await drawnTitles()).slice(0, 2)).not.toContain('apple pie')

  await click('org-sort-title')
  expect((await drawnTitles()).slice(0, 2), 'by name, whatever the case').toEqual(['apple pie', 'filler 000'])
  await click('org-sort-title')
  expect((await drawnTitles())[0]).toBe('Zebra crossing')

  await click('org-sort-type')
  expect(await page$('data-sort')).toBe('type:asc')
  await click('org-sort-type')
  expect((await drawnTitles())[0], 'memo sorts after article').toBe('Mango')
  await shot('02-sorted')

  // Scrolling to the end draws the end.
  await click('org-sort-title')
  await click('org-sort-title')
  await chromeEval(`(() => { const l = ${Q('org-list')}; l.scrollTop = l.scrollHeight })()`)
  await poll(drawnTitles, (t) => t.includes('apple pie'), 'the last rows to be drawn')

  // The order is remembered.
  await click('org-close')
  await openOrganizer()
  expect(await page$('data-sort')).toBe('title:desc')
})

test('search narrows the list by title, name, address and tag', async () => {
  const alice = someone()
  const bob = someone()
  const a = await letter(alice, 'Quarterly numbers')
  await letter(alice, 'Holiday plans')
  const b = await letter(bob, 'Numbers station')
  await shell.setPetname('eth-eip191', b.key, 'Bob the builder')
  await shell.filing({ do: 'tag', hashes: [a.hash], add: ['finance'] })
  await openOrganizer()

  const type = async (text: string): Promise<void> => {
    await chromeEval(`(() => { const i = ${Q('org-search')}; i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  }
  await type('numbers')
  await poll(rowCount, (n) => n === 2, 'two titles to match')
  await type('builder')
  await poll(drawnTitles, (t) => t.length === 1 && t[0] === 'Numbers station', 'the petname to match')
  await type('finance')
  await poll(drawnTitles, (t) => t.length === 1 && t[0] === 'Quarterly numbers', 'the tag to match')
  await type(b.key.slice(4, 14))
  await poll(rowCount, (n) => n === 1, 'the address to match')
  await type('no such thing')
  await poll(rowCount, (n) => n === 0, 'nothing to match')
  expect(await chromeEval<string>(`document.querySelector('.org-empty').textContent`)).toMatch(/Nothing matches/)
})

test('select many, then file, tag, mark and delete them together', async () => {
  const signer = someone()
  const hashes: string[] = []
  for (const t of ['one', 'two', 'three', 'four', 'five']) hashes.push((await letter(signer, t)).hash)
  await shell.filing({ do: 'folder-create', name: 'News' })
  await openOrganizer()
  await click('org-sort-title') // five, four, one, three, two

  await clickRow(hashes[4])
  expect(await selectedCount()).toBe(1)
  await clickRow(hashes[3], { shift: true })
  expect(await selectedCount(), 'shift-click takes the run between: five, four').toBe(2)
  await clickRow(hashes[0], { ctrl: true })
  expect(await selectedCount(), 'ctrl-click adds one').toBe(3)
  expect(await chromeEval<string>(`${Q('org-bulk-count')}.textContent`)).toBe('3 selected')
  await shot('03-selected')

  // File them, through the dialog a person would use.
  await click('org-bulk-move')
  await chromeEval(`document.querySelector('[data-testid="org-move-folder"]').click()`)
  await settled(async () => (await shell.organizerRows()).filter((r) => r.folderId !== null).length === 3, 'three letters filed')
  await poll(() => chromeEval<string>(`document.querySelector('[data-testid="org-folder"] .org-rail-n').textContent`), (n) => n === '3', 'the folder count')

  // Tag them.
  await click('org-bulk-tag')
  await chromeEval(`(() => { ${Q('org-tag-input')}.value = 'Keep, later'; ${Q('org-tag-ok')}.click() })()`)
  await settled(async () => (await shell.tags()).length === 2, 'two tags')
  expect(await shell.tags()).toEqual([
    { tag: 'keep', things: 3 },
    { tag: 'later', things: 3 }
  ])
  await poll(() => chromeEval<number>(`document.querySelectorAll('[data-testid="org-tag"]').length`), (n) => n === 2, 'tags in the rail')

  // A folder is a view of its own.
  await chromeEval(`document.querySelector('[data-testid="org-folder"]').click()`)
  expect(await rowCount()).toBe(3)
  expect(await chromeEval<string>(`${Q('org-heading')}.textContent`)).toBe('News')
  await shot('04-folder')
  await click('org-view-unfiled')
  expect(await rowCount()).toBe(2)

  // Read, all at once.
  await click('org-view-all')
  await click('org-select-all')
  expect(await selectedCount()).toBe(5)
  await click('org-bulk-read')
  await settled(async () => (await shell.organizerRows()).every((r) => r.read), 'all read')
  await poll(() => chromeEval<string>(`${Q('org-view-unread')}.querySelector('.org-rail-n').textContent`), (n) => n === '0', 'the unread count')

  // Delete two: asked once, for both.
  await click('org-bulk-clear')
  await clickRow(hashes[0])
  await clickRow(hashes[1], { ctrl: true })
  await click('org-bulk-delete')
  expect(await chromeEval<string>(`document.querySelector('.evm-modal-title').textContent`)).toBe('Delete 2 letters?')
  await click('danger-confirm')
  await poll(rowCount, (n) => n === 3, 'two letters gone')
  expect((await shell.feed({})).length).toBe(3)
})

test('unnamed senders are listed by address, and naming one names all its letters', async () => {
  const news = someone()
  const stranger = someone()
  const friend = someone()
  let newsKey = ''
  for (let i = 0; i < 4; i++) newsKey = (await letter(news, `story ${i}`)).key
  const strangerKey = (await letter(stranger, 'hello')).key
  const f = await letter(friend, 'from a friend')
  await shell.setPetname('eth-eip191', f.key, 'Friend')
  await openOrganizer()

  expect(await chromeEval<string>(`${Q('org-view-unnamed')}.querySelector('.org-rail-n').textContent`), 'two addresses, not five letters').toBe('2')
  await click('org-view-unnamed')
  const senders = await chromeEval<{ key: string; letters: string }[]>(
    `[...document.querySelectorAll('[data-testid="org-sender-row"]')].map((r) => ({ key: r.dataset.authorKey, letters: r.dataset.letters }))`
  )
  expect(senders, 'most letters first').toEqual([
    { key: newsKey, letters: '4' },
    { key: strangerKey, letters: '1' }
  ])
  await shot('05-unnamed')

  // Name… is the same dialog as everywhere else.
  await chromeEval(`document.querySelector('[data-testid="org-sender-name"]').click()`)
  await poll(() => chromeEval<boolean>(`document.querySelector('.evm-modal-overlay') !== null`), (v) => v, 'the naming dialog')
  await chromeEval(`document.querySelector('.evm-modal-overlay').remove()`)

  await shell.setPetname('eth-eip191', senders[0].key, 'The Daily')
  await poll(
    () => chromeEval<number>(`document.querySelectorAll('[data-testid="org-sender-row"]').length`),
    (n) => n === 1,
    'the named address to leave the list'
  )
  await click('org-view-all')
  const named = await chromeEval<number>(`[...document.querySelectorAll('.org-c-from.org-named')].filter((n) => n.textContent === 'The Daily').length`)
  expect(named, 'every letter of theirs now carries the name').toBe(4)
})

test('the keyboard walks, selects, marks and deletes; Enter opens and leaves the page', async () => {
  const signer = someone()
  for (const t of ['a', 'b', 'c', 'd']) await letter(signer, t)
  await openOrganizer()
  await click('org-sort-title') // a, b, c, d

  await key('ArrowDown')
  expect(await selectedCount()).toBe(1)
  expect(await chromeEval<string>(`document.querySelector('.org-row--cursor .org-c-title').textContent.replace('●', '')`)).toBe('a')
  await key('ArrowDown', { shift: true })
  await key('ArrowDown', { shift: true })
  expect(await selectedCount(), 'shift extends the run').toBe(3)
  await shot('06-details-many')

  await key('r')
  await settled(async () => (await shell.organizerRows()).filter((r) => r.read).length === 3, 'three marked read')
  const unread = (): Promise<string> => chromeEval(`${Q('org-view-unread')}.querySelector('.org-rail-n').textContent`)
  await poll(unread, (n) => n === '1', 'the page to show them read')
  await key('r')
  await settled(async () => (await shell.organizerRows()).filter((r) => r.read).length === 0, 'and unread again')

  await poll(unread, (n) => n === '4', 'the page to show them unread')
  await key('a', { ctrl: true })
  expect(await selectedCount()).toBe(4)
  await key('Escape')
  expect(await selectedCount(), 'Escape lets the selection go first').toBe(0)
  expect(await chromeEval<boolean>(`${Q('organizer-page')}.hidden`)).toBe(false)

  await key('ArrowUp') // from nothing, up is the last row
  await key('Delete')
  await click('danger-confirm')
  await poll(rowCount, (n) => n === 3, 'd deleted')

  await key('ArrowDown')
  await shot('07-details-one')
  expect(await chromeEval<string>(`${Q('org-details')}.querySelector('.org-details-title').textContent`)).toBe('a')
  expect(await chromeEval<string>(`${Q('org-details-size')}.textContent`)).toMatch(/bytes/)
  await key('Enter')
  await poll(() => chromeEval<boolean>(`${Q('organizer-page')}.hidden`), (v) => v, 'the page to step aside')
  await poll(() => shell.organizerRows().then((r) => r.find((x) => x.title === 'a')?.read), (v) => v === true, 'the letter opened')

  // The page comes back as it was left, selection and all; Escape lets the
  // selection go, and with nothing selected closes the page.
  await openOrganizer()
  expect(await selectedCount()).toBe(1)
  await key('Escape')
  expect(await chromeEval<boolean>(`${Q('organizer-page')}.hidden`)).toBe(false)
  await key('Escape')
  expect(await chromeEval<boolean>(`${Q('organizer-page')}.hidden`)).toBe(true)
})

test('right-click offers the same actions, in the feed and in the organizer', async () => {
  const signer = someone()
  const a = await letter(signer, 'alpha')
  const b = await letter(signer, 'beta')
  await shell.filing({ do: 'folder-create', name: 'Inbox' })

  const menuOf = (hashes: string[]): Promise<{ id: string; label: string }[] | null> =>
    shell.app.evaluate(async (electron, h) => {
      const s = (electron.app as unknown as { __shell: { thingMenu: (x: unknown) => unknown } }).__shell
      return s.thingMenu(h) as never
    }, hashes)
  /** Answer the next menu with this item: a native menu cannot be pressed here. */
  const choose = (id: string): Promise<void> =>
    shell.app.evaluate(async (electron, want) => {
      ;(electron.app as unknown as { __shell: { menuChoice: string | null } }).__shell.menuChoice = want
    }, id)
  const rightClick = (selector: string): Promise<void> =>
    chromeEval(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)

  // Every word of the menu is main's, and it fits what was clicked.
  expect((await menuOf([a.hash]))!.map((i) => i.id)).toEqual(['open', 'send', 'move', 'tag', 'classify', 'read', 'name', 'rule', 'copy-address', 'delete'])
  expect((await menuOf([a.hash, b.hash]))!.map((i) => i.label)).toEqual([
    'Move 2 letters to a folder…',
    'Tag 2 letters…',
    'Classify 2 letters…',
    'Mark as read',
    'Mark as unread',
    'Delete 2 letters…'
  ])
  expect(await menuOf(['not a hash'])).toBeNull()
  expect(await menuOf(['0'.repeat(64)]), 'a letter this library does not hold has no menu').toBeNull()

  // In the feed, with the organizer never opened.
  const feedRow = '.sh-feed-item[data-author-key]'
  await poll(() => chromeEval<number>(`document.querySelectorAll(${JSON.stringify(feedRow)}).length`), (n) => n === 2, 'the feed rows')
  await choose('read')
  await rightClick(feedRow) // the newest: beta
  await settled(async () => (await shell.organizerRows()).find((r) => r.envelopeHash === b.hash)?.read === true, 'beta marked read')
  expect((await menuOf([b.hash]))!.map((i) => i.id), 'and its menu now offers the opposite').toContain('unread')

  // Filing alpha takes it out of the top of the feed and into its folder.
  await choose('move')
  await rightClick(`.sh-feed-item[data-thing="${a.hash}"]`)
  await poll(() => chromeEval<boolean>(`${Q('org-move')} !== null`), (v) => v, 'the move dialog, over the feed')
  await chromeEval(`document.querySelector('[data-testid="org-move-folder"]').click()`)
  await settled(async () => (await shell.organizerRows()).find((r) => r.envelopeHash === a.hash)?.folderId !== null, 'alpha filed')
  await poll(() => chromeEval<number>(`document.querySelectorAll(${JSON.stringify(feedRow)}).length`), (n) => n === 1, 'only beta is left at the top')

  await choose('delete')
  await rightClick(feedRow)
  await poll(() => chromeEval<string>(`document.querySelector('.evm-modal-title')?.textContent ?? ''`), (t) => t === 'Delete this article?', 'one confirmation')
  await click('danger-confirm')
  await settled(async () => (await shell.organizerRows()).length === 1, 'beta deleted')

  // In the organizer: on a row outside the selection it acts on that row.
  await openOrganizer()
  await choose('tag')
  await rightClick(`[data-testid="org-row"][data-hash="${a.hash}"]`)
  await poll(() => chromeEval<boolean>(`${Q('org-tag')} !== null`), (v) => v, 'the tag dialog')
  expect(await selectedCount(), 'the row right-clicked is the selection').toBe(1)
  await chromeEval(`(() => { ${Q('org-tag-input')}.value = 'kept'; ${Q('org-tag-ok')}.click() })()`)
  await settled(async () => (await shell.tags()).some((t) => t.tag === 'kept'), 'alpha tagged')

  // "Always file letters from this sender" opens the rules with that sender chosen.
  await choose('rule')
  await rightClick(`[data-testid="org-row"][data-hash="${a.hash}"]`)
  await poll(() => chromeEval<boolean>(`${Q('org-rules')} !== null`), (v) => v, 'the rules dialog')
  expect(await chromeEval<string>(`${Q('org-rule-when')}.selectedOptions[0].textContent`)).toMatch(/^From 0x/)
  await shot('08-rules')
  await chromeEval(`document.querySelector('.evm-modal-overlay').remove()`)

  // Dismissing the menu does nothing.
  await choose('nothing-on-the-menu')
  await rightClick(`[data-testid="org-row"][data-hash="${a.hash}"]`)
  await new Promise((r) => setTimeout(r, 300))
  expect(await chromeEval<boolean>(`document.querySelector('.evm-modal-overlay') === null`)).toBe(true)
  expect((await shell.organizerRows()).length).toBe(1)
})
