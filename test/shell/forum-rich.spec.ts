import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, jsToCbor, secp256k1, schnorr, type ShellHandle } from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { buildBundle as formatBuildBundle, fromHex, hash, parseBundle, toHex } from '../../src/format/index.js'
import { eventId, THING_KIND, type NostrEvent } from '../../src/shell/nostr/event.js'

// ── Posts with pictures or video in a forum ──────────────────────────────────
// An article is too big for a relay event (its program alone is over the cap),
// so in a forum it travels as a pointer: a name, a size, and where to get it.
// What this file holds:
//  - a small one, in a forum you joined, is fetched without a press;
//  - a big one, or one that does not say how big it is, waits on the Forum
//    page, named and sized, until fetch is pressed;
//  - a pointer into a forum you did NOT join is never followed;
//  - publishing an article written into a forum posts it there, served from
//    this computer, with its size on the pointer.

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

async function pointer(a: { hash: string; size: number }, locator: string, group: string, title: string, withSize = true): Promise<void> {
  const priv = schnorr.utils.randomSecretKey()
  const unsigned = {
    pubkey: toHex(schnorr.getPublicKey(priv)),
    created_at: Math.floor(Date.now() / 1000),
    kind: THING_KIND,
    tags: [['t', 'thing'], ['x', a.hash], ['thing-type', 'article'], ['thing-group', group], ['thing-fetch', locator], ['thing-title', title], ...(withSize ? [['thing-size', String(a.size)]] : [])],
    content: ''
  }
  const id = eventId(unsigned)
  const event: NostrEvent = { ...unsigned, id, sig: toHex(await schnorr.sign(fromHex(id), priv)) }
  relay.broadcast(event)
}

const held = async (): Promise<string[]> => (await shell.feed({ limit: 200 })).map((r) => r.envelopeHash as string)
const waiting = (): Promise<{ hash: string; state: string; text: string }[]> =>
  ev(`[...document.querySelectorAll('[data-testid=forum-waiting-row]')].map((r) => ({ hash: r.dataset.hash, state: r.dataset.state, text: r.innerText }))`)
const stories = (): Promise<string[]> => ev(`[...document.querySelectorAll('[data-testid=forum-row] [data-testid=forum-title]')].map((r) => r.textContent)`)

test('a small post is fetched by itself; a big one, and one of no stated size, wait for a press', async () => {
  const small = await article('Small news', '/small.thing', forum)
  expect(small.size).toBeLessThan(100_000)
  await pointer(small, `${base}/small.thing`, forum, 'Small news')
  await expect.poll(held, { timeout: 20_000 }).toContain(small.hash)
  await expect.poll(stories, { timeout: 10_000 }).toEqual(['Small news'])
  // What a rich letter says first is shown on its page, like a post's text.
  expect((await ev<{ text: string | null }>(`window.shell.forumItem(${JSON.stringify(small.hash)}).then((r) => r.story)`)).text).toBe('About Small news.')

  const big = await article('Big news', '/big.thing', forum, 200_000)
  await pointer(big, `${base}/big.thing`, forum, 'Big news')
  const unsized = await article('How big?', '/unsized.thing', forum)
  await pointer(unsized, `${base}/unsized.thing`, forum, 'How big?', false)
  await expect.poll(async () => (await waiting()).map((w) => w.text.replace(/\s+/g, ' ').trim()).sort(), { timeout: 15_000 }).toEqual([
    expect.stringMatching(/^Big news \[article\] 2\d\d kB fetch$/),
    'How big? [article] size not given fetch'
  ])
  await new Promise((r) => setTimeout(r, 1500))
  expect(hits, 'neither was asked for').toEqual(['/small.thing'])

  // A forum that was not joined: its pointer is an offer like any other.
  const elsewhere = 'ab'.repeat(32)
  const other = await article('Elsewhere', '/other.thing', elsewhere)
  await pointer(other, `${base}/other.thing`, elsewhere, 'Elsewhere')
  await expect.poll(async () => (await shell.offers()).some((o) => o.envelopeHash === other.hash), { timeout: 10_000 }).toBe(true)
  await new Promise((r) => setTimeout(r, 1500))
  expect(hits).toEqual(['/small.thing'])

  // A press fetches the big one, and it joins the stories.
  await ev(`document.querySelector('[data-testid=forum-waiting-row][data-hash="${big.hash}"] [data-testid=forum-waiting-fetch]').click()`)
  await expect.poll(held, { timeout: 20_000 }).toContain(big.hash)
  await expect.poll(async () => (await stories()).sort(), { timeout: 10_000 }).toEqual(['Big news', 'Small news'])
  expect((await waiting()).map((w) => w.hash)).toEqual([unsized.hash])
})

test('"never" on the Forums screen stops fetching without a press', async () => {
  await ev(`document.querySelector('[data-testid=forum-nav-forums]').click()`)
  await expect.poll(() => ev<boolean>(`!!document.querySelector('[data-testid=forum-auto-fetch]')`), { timeout: 10_000 }).toBe(true)
  await ev(`(() => { const s = document.querySelector('[data-testid=forum-auto-fetch]'); s.value = '0'; s.dispatchEvent(new Event('change')) })()`)
  await ev(`document.querySelector('[data-testid=forums-close]').click()`)
  await expect.poll(() => ev<number>(`window.shell.forumAutoFetch().then((r) => r.bytes)`), { timeout: 5_000 }).toBe(0)
  const before = hits.length
  const quiet = await article('Quiet', '/quiet.thing', forum)
  await pointer(quiet, `${base}/quiet.thing`, forum, 'Quiet')
  await expect.poll(async () => (await waiting()).some((w) => w.hash === quiet.hash), { timeout: 15_000 }).toBe(true)
  await new Promise((r) => setTimeout(r, 1500))
  expect(hits.length).toBe(before)
})

test('an article written into the forum is posted there when it is published', async () => {
  test.setTimeout(90_000)
  await ev(`document.querySelector('[data-testid=forum-nav-submit]').click()`)
  await expect.poll(() => ev<boolean>(`!!document.querySelector('[data-testid=forum-submit-article]')`), { timeout: 10_000 }).toBe(true)
  await ev(`document.querySelector('[data-testid=forum-submit-article]').click()`)
  // The editor is up once the program has streamed a draft; it is tagged into the forum.
  await expect.poll(async () => ((await shell.drafts())[0]?.args as { inGroup?: string } | undefined)?.inGroup, { timeout: 20_000 }).toBe(forum)
  const pending = async (): Promise<Record<string, unknown>> =>
    (await shell.app.evaluate(async (electron) => {
      const s = (electron.app as unknown as { __shell: { publishDraft: () => Record<string, unknown> } }).__shell
      return s.publishDraft() as never
    })) as Record<string, unknown>
  await expect.poll(async () => (await pending()).status, { timeout: 25_000 }).toBe('pending')
  await expect.poll(() => ev<boolean>(`!!document.querySelector('[data-testid=confirm-post-forum]')`), { timeout: 15_000 }).toBe(true)
  expect(await ev<string>(`document.querySelector('[data-testid=confirm-post-forum]').parentElement.textContent`)).toContain('Post it to Coffee Talk')
  expect(await ev<boolean>(`document.querySelector('[data-testid=confirm-post-forum]').checked`)).toBe(true)
  const posted = relay.received.length
  await ev(`[...document.querySelectorAll('[data-testid=confirm-approve]')].pop().click()`)

  // The relay is given a pointer: no bytes, the forum, a magnet, and the size.
  await expect.poll(() => relay.received.slice(posted).filter((e) => e.kind === THING_KIND && e.tags.some((t) => t[0] === 'thing-type' && t[1] === 'article')).length, { timeout: 30_000 }).toBe(1)
  const event = relay.received.slice(posted).find((e) => e.tags.some((t) => t[0] === 'thing-type' && t[1] === 'article'))!
  const tag = (name: string): string | undefined => event.tags.find((t) => t[0] === name)?.[1]
  expect(event.content).toBe('')
  expect(tag('thing-group')).toBe(forum)
  expect(tag('thing-fetch')).toMatch(/^magnet:/)
  expect(Number(tag('thing-size'))).toBeGreaterThan(32_768)
  // And it is being served, or the pointer would be a lie.
  const mine = tag('x')!
  expect(JSON.stringify((await shell.transfers()).sharing)).toContain(mine)
})
