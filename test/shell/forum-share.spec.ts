import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, jsToCbor, secp256k1, type ShellHandle } from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { buildBundle as formatBuildBundle, hash, parseBundle, toHex } from '../../src/format/index.js'
import { THING_KIND } from '../../src/shell/nostr/event.js'

// ── A letter passed on with a note ────────────────────────────────────────────
// (the scaffolding is forum-rich.spec.ts's)
// An article is too big for a relay event (its program alone is over the cap),
// so in a forum it travels as a pointer: a name, a size, and where to get it.
// What this file holds:
//  - a small one, in a forum you joined, is fetched without a press;
//  - a big one, or one that does not say how big it is, waits on the Forum
//    page, named and sized, until fetch is pressed;
//  - a pointer into a forum you did NOT join is never followed;
//  - publishing an article written into a forum posts it there, served from
//    this computer, with its size on the pointer.

const SHARE = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'share.html')))
const PNG = readFileSync(join(__dirname, '..', 'fixtures', 'poster.png'))
const ARTICLE = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'article.html')))

let shell: ShellHandle
let relay: TestRelay
let server: Server
let base = ''
let forum = ''
const routes = new Map<string, Buffer>()
const hits: string[] = []

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    hits.push(path)
    const body = routes.get(path)
    if (!body) return void res.writeHead(404).end('no route')
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) })
    res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  relay = await startRelay()
  const coffee = await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), { type: 'group', args: jsToCbor({ name: 'Coffee Talk', purpose: 'Talk.', notes: '', members: [] }) })
  forum = toHex(hash(parseBundle(coffee).envelope))
  shell = await launchShell({ extraEnv: { SHELL_SUGGESTED_RELAY: relay.url, SHELL_WELCOME_FORUM_B64: Buffer.from(coffee).toString('base64'), SHELL_FORUM_AUTO_BYTES: '100000' } })
  expect((await ev<{ error?: string }>(`window.shell.forumJoin('Ann')`)).error).toBeUndefined()
  await ev(`window.__shellChrome.openForumPage()`)
})
test.afterAll(async () => {
  await shell?.close()
  await relay?.close()
  await new Promise<void>((r) => server.close(() => r()))
})

function ev<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

/** An article by a stranger, in `group`, served at `path`; `pad` bytes of body make it as big as wanted. */
async function article(title: string, path: string, group: string, pad = 0): Promise<{ hash: string; size: number }> {
  const tar = await formatBuildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
    program: ARTICLE,
    type: 'article',
    args: jsToCbor({ title, deck: `About ${title}.`, blocks: [{ type: 'paragraph', text: 'x'.repeat(pad) }], inGroup: group })
  })
  routes.set(path, Buffer.from(tar))
  return { hash: toHex(hash(parseBundle(tar).envelope)), size: tar.length }
}

const held = async (): Promise<string[]> => (await shell.feed({ limit: 200 })).map((r) => r.envelopeHash as string)

type ModeState = { viewWcId: number | null; editWcId: number | null; previewWcId: number | null } | null
async function cageEval<T>(js: string, which: 'view' | 'edit' | 'preview'): Promise<T> {
  return shell.app.evaluate(
    async (electron, a) => {
      const s = (electron.app as unknown as { __shell: { modeState: () => ModeState } }).__shell.modeState()
      const id = a.which === 'edit' ? s?.editWcId : a.which === 'preview' ? s?.previewWcId : s?.viewWcId
      if (id == null) throw new Error(`no ${a.which} cage`)
      const wc = electron.webContents.fromId(id)
      if (!wc || wc.isDestroyed()) throw new Error('cage gone')
      return (await Promise.race([wc.executeJavaScript(a.js), new Promise((_r, reject) => setTimeout(() => reject(new Error('cage did not answer')), 8000))])) as never
    },
    { which, js }
  )
}
const inCage = <T,>(js: string, which: 'view' | 'edit' | 'preview'): Promise<T | null> => cageEval<T>(js, which).catch(() => null)

// A share is small: a note, perhaps a preview, and the NAME of a letter with
// where to get it. The big letter is never fetched because the small one
// arrived. It is fetched when its reader presses fetch, and what arrives is
// held to the hash the share named.

test('a shared note in a forum names a letter; fetching that letter is a press', async () => {
  const big = await article('The whole film', '/film.thing', 'cd'.repeat(32), 50_000)
  const stranger = ethSigner(secp256k1.utils.randomSecretKey())
  const share = await formatBuildBundle(stranger, {
    program: SHARE,
    type: 'share',
    args: jsToCbor({ title: 'Worth your evening', note: 'Shot over a year. Watch the last ten minutes.', about: big.hash, aboutTitle: 'The whole film', aboutType: 'article', aboutSize: 1_420_000_000, fetch: `${base}/film.thing`, inGroup: forum })
  })
  const shareHash = toHex(hash(parseBundle(share).envelope))
  expect((await shell.ingest(share)).status).toBe('valid')

  await ev(`document.querySelector('.hn-brand').click()`)
  await expect.poll(() => ev<string[]>(`[...document.querySelectorAll('[data-testid=forum-row] .hn-titleline')].map((r) => r.textContent)`), { timeout: 10_000 }).toEqual(['Worth your evening [share]'])
  await ev(`document.querySelector('[data-testid=forum-title]').click()`)
  await expect.poll(() => ev<string | null>(`document.querySelector('[data-testid=forum-about]')?.innerText.replace(/\\s+/g, ' ').trim() ?? null`), { timeout: 10_000 }).toBe('about: The whole film [article] 1.42 GB fetch')
  expect(await ev<string>(`document.querySelector('[data-testid=forum-story-text]').textContent`)).toBe('Shot over a year. Watch the last ten minutes.')
  await new Promise((r) => setTimeout(r, 1500))
  expect(hits, 'nothing was asked for').toEqual([])
  expect(await held()).not.toContain(big.hash)

  // Opened as a letter: the header names what it is about and offers the fetch, with the size it was told.
  await ev(`window.__shellChrome.openThing(${JSON.stringify(shareHash)})`)
  await expect.poll(() => ev<string | null>(`document.querySelector('[data-testid=header-about]')?.textContent ?? null`), { timeout: 15_000 }).toBe('about The whole film')
  expect(await ev<string>(`document.querySelector('[data-testid=header-about]').dataset.known`)).toBe('0')
  expect(await ev<string>(`document.querySelector('[data-testid=header-about-fetch]').textContent`)).toBe('Fetch it (1.42 GB)')
  await expect.poll(() => inCage<string>(`document.getElementById('about-facts')?.textContent ?? ''`, 'view'), { timeout: 15_000 }).toBe('article · 1.42 GB')

  // The press. What arrives is the letter that was named, and it opens.
  await ev(`document.querySelector('[data-testid=header-about-fetch]').click()`)
  await expect.poll(held, { timeout: 20_000 }).toContain(big.hash)
  expect(hits).toEqual(['/film.thing'])
  await ev(`window.__shellChrome.openThing(${JSON.stringify(shareHash)})`)
  await expect.poll(() => ev<string | null>(`document.querySelector('[data-testid=header-about]')?.dataset.known ?? null`), { timeout: 15_000 }).toBe('1')
  expect(await ev<boolean>(`!!document.querySelector('[data-testid=header-about-fetch]')`)).toBe(false)
})

test('a share that names one letter and points at another keeps nothing', async () => {
  const promised = await article('Promised', '/promised.thing', 'cd'.repeat(32))
  const other = await article('Something else', '/other.thing', 'cd'.repeat(32))
  const share = await formatBuildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
    program: SHARE,
    type: 'share',
    args: jsToCbor({ title: 'Trust me', note: '', about: promised.hash, aboutTitle: 'Promised', aboutType: 'article', aboutSize: promised.size, fetch: `${base}/other.thing` })
  })
  const shareHash = toHex(hash(parseBundle(share).envelope))
  expect((await shell.ingest(share)).status).toBe('valid')
  const r = await ev<{ open?: string; error?: string }>(`window.shell.openAbout(${JSON.stringify(shareHash)})`)
  expect(r.open).toBeUndefined()
  expect(r.error).toMatch(/different letter/)
  const all = await held()
  expect(all).not.toContain(promised.hash)
  expect(all).not.toContain(other.hash)
})

test('passing a letter on: a note and a preview, posted to the forum, and the letter is served', async () => {
  test.setTimeout(120_000)
  const mine = await article('Launch day', '/launch.thing', 'cd'.repeat(32), 40_000)
  expect((await shell.ingest(routes.get('/launch.thing')!)).status).toBe('valid')

  const started = await ev<{ id?: string; error?: string }>(`window.shell.newShare(${JSON.stringify(mine.hash)})`)
  expect(started.id, String(started.error ?? '')).toBeTruthy()
  const draft = (await shell.drafts()).find((d) => d.id === started.id)!
  expect(draft.args).toMatchObject({ about: mine.hash, aboutTitle: 'Launch day', aboutType: 'article', aboutSize: mine.size, inGroup: forum })
  expect((draft.args as { fetch: string }).fetch).toMatch(/^magnet:/)
  // The letter is served from the moment it is offered to anyone.
  expect(JSON.stringify((await shell.transfers()).sharing)).toContain(mine.hash)

  await ev(`window.__shellChrome.openThing(${JSON.stringify(started.id)})`)
  await expect.poll(() => inCage<boolean>(`!!document.getElementById('edit-note')`, 'edit'), { timeout: 20_000 }).toBe(true)
  await cageEval(
    `(() => {
      const set = (id, v) => { const i = document.getElementById(id); i.value = v; i.dispatchEvent(new Event('input')) }
      set('edit-title', 'We launched')
      set('edit-note', 'The full film is big. Here is a taste.')
      const file = new File([Uint8Array.from(${JSON.stringify(Array.from(PNG))})], 'taste.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const input = document.getElementById('edit-preview')
      input.files = dt.files
      input.dispatchEvent(new Event('change'))
    })()`,
    'edit'
  )
  await expect.poll(() => inCage<string>(`document.getElementById('edit-preview-state').textContent`, 'edit'), { timeout: 15_000 }).toMatch(/^Preview chosen/)
  await cageEval(`(() => { const i = document.getElementById('edit-caption'); i.value = 'Minute one'; i.dispatchEvent(new Event('input')) })()`, 'edit')
  // The preview pane draws the picture and the card, and keeps what the shell seeded.
  await expect.poll(() => inCage<boolean>(`(() => { const m = document.getElementById('preview-media'); return !!m && m.tagName === 'IMG' && m.naturalWidth > 0 })()`, 'preview'), { timeout: 25_000 }).toBe(true)
  expect(await cageEval<string>(`document.body.innerText`, 'preview')).toContain('Launch day')

  const pending = async (): Promise<Record<string, unknown>> =>
    (await shell.app.evaluate(async (electron) => (electron.app as unknown as { __shell: { publishDraft: () => Record<string, unknown> } }).__shell.publishDraft() as never)) as Record<string, unknown>
  await expect.poll(async () => (await pending()).status, { timeout: 25_000 }).toBe('pending')
  await expect.poll(() => ev<boolean>(`!!document.querySelector('[data-testid=confirm-post-forum]')`), { timeout: 15_000 }).toBe(true)
  const before = relay.received.length
  await ev(`[...document.querySelectorAll('[data-testid=confirm-approve]')].pop().click()`)
  const posted = (): typeof relay.received => relay.received.slice(before).filter((e) => e.kind === THING_KIND && e.tags.some((t) => t[0] === 'thing-type' && t[1] === 'share'))
  await expect.poll(() => posted().length, { timeout: 30_000 }).toBe(1)
  const shareHash = posted()[0]!.tags.find((t) => t[0] === 'x')![1]!
  expect(posted()[0]!.tags.find((t) => t[0] === 'thing-group')?.[1]).toBe(forum)

  // What was signed: the note, the preview, and the pointer to the letter, unchanged by the editing.
  const row = (await shell.feed({ limit: 200 })).find((r) => r.envelopeHash === shareHash)!
  expect(row.title).toBe('We launched')
  await ev(`window.__shellChrome.openThing(${JSON.stringify(shareHash)})`)
  await expect.poll(() => inCage<boolean>(`(() => { const m = document.getElementById('preview-media'); return !!m && m.naturalWidth > 0 })()`, 'view'), { timeout: 25_000 }).toBe(true)
  expect(await cageEval<string>(`document.querySelector('#view-preview figcaption').textContent`, 'view')).toBe('Minute one')
  expect(await ev<string>(`document.querySelector('[data-testid=header-about]').dataset.known`)).toBe('1')
})

test('a clip as the preview is a player, and a share of its own needs no other letter', async () => {
  // The clip need not decode: what is under test is that a video preview
  // mounts a <video> pointed at the attachment, as an article's video does.
  const clip = new Uint8Array(4096).fill(7)
  const share = await formatBuildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
    program: SHARE,
    type: 'share',
    args: jsToCbor({ title: 'From the roof', note: 'Thirty seconds.', preview: { caption: 'Sunset', alt: 'The sun going down over the harbour' } }),
    attachments: new Map([['preview', { bytes: clip, mime: 'video/mp4' }]])
  })
  const shareHash = toHex(hash(parseBundle(share).envelope))
  expect((await shell.ingest(share)).status).toBe('valid')
  await ev(`window.__shellChrome.openThing(${JSON.stringify(shareHash)})`)
  await expect
    .poll(() => inCage<{ tag: string; src: string; controls: boolean; label: string | null; about: boolean }>(
      `(() => { const m = document.getElementById('preview-media'); return m ? { tag: m.tagName, src: m.src, controls: m.controls, label: m.getAttribute('aria-label'), about: !!document.getElementById('view-about') } : null })()`,
      'view'
    ), { timeout: 20_000 })
    .toMatchObject({ tag: 'VIDEO', src: expect.stringMatching(/^thing:\/\/.+\/att\/preview$/), controls: true, label: 'The sun going down over the harbour', about: false })
  expect(await ev<boolean>(`!!document.querySelector('[data-testid=header-about]')`)).toBe(false)
})
