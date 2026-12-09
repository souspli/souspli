import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── The feed walks your folders ──────────────────────────────────────────────
// With All chosen and nothing in the find box, the feed is a browser: the
// folders here (each with what is unread and what it holds, counting the
// folders inside it), then the letters filed here. Mine, To you, Replies and
// the find box are questions asked of everything, wherever it is filed.

let shell: ShellHandle
let dir = ''

test.beforeEach(async () => {
  test.setTimeout(90_000)
  dir = mkdtempSync(join(tmpdir(), 'shell-folders-'))
  shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir } })
})
test.afterEach(async () => {
  await shell?.close()
  rmSync(dir, { recursive: true, force: true })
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

async function shot(name: string): Promise<void> {
  const out = process.env.ORGANIZER_SHOTS
  if (!out) return
  await new Promise((r) => setTimeout(r, 500))
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${name}.png`), Buffer.from(png, 'base64'))
}

const page = new TextEncoder().encode('<!doctype html><p>a letter</p>')
type Signer = ReturnType<typeof ethSigner>
let n = 0
async function letter(signer: Signer, title: string): Promise<string> {
  const outcome = await shell.ingest(
    await buildBundle(signer, { type: 'article', program: page, args: new Map([['title', title]]), created: 1_700_000_000 + n++ })
  )
  expect(outcome.status).toBe('valid')
  return outcome.envelopeHash as string
}

interface Seen {
  head: string
  path: string | null
  pathUnread: string | null
  folders: { name: string; unread: number; total: number }[]
  letters: string[]
}
const see = (): Promise<Seen> =>
  chromeEval<Seen>(`(() => ({
    head: document.querySelector('[data-testid=feed-head-label]')?.textContent ?? '',
    path: document.querySelector('[data-testid=feed-path]')?.getAttribute('data-path') ?? null,
    pathUnread: document.querySelector('[data-testid=feed-path-unread]')?.textContent ?? null,
    folders: [...document.querySelectorAll('[data-testid=feed-folder]')].map((e) => ({
      name: e.querySelector('.sh-feed-folder-name').textContent,
      unread: Number(e.getAttribute('data-unread')),
      total: Number(e.getAttribute('data-total'))
    })),
    letters: [...document.querySelectorAll('.sh-feed-list .sh-feed-item')].map((e) => e.getAttribute('data-thing'))
  }))()`)
const enter = (id: number): Promise<unknown> => chromeEval(`document.querySelector('[data-testid=feed-folder][data-folder-id="${id}"]').click()`)
const up = (): Promise<unknown> => chromeEval(`document.querySelector('[data-testid=feed-path-up]').click()`)
const scope = (s: string): Promise<unknown> => chromeEval(`document.querySelector('[data-testid=feed-filter-${s}]').click()`)

async function library(): Promise<{ news: number; cbc: number; other: number; all: string[]; inNews: string[]; inCbc: string[]; loose: string; signer: Signer }> {
  const signer = ethSigner(secp256k1.utils.randomSecretKey())
  const news = (await shell.filing({ do: 'folder-create', name: 'news' })).folder.id as number
  const cbc = (await shell.filing({ do: 'folder-create', name: 'cbc', parentId: news })).folder.id as number
  const other = (await shell.filing({ do: 'folder-create', name: 'other' })).folder.id as number
  const inNews = [await letter(signer, 'news 1'), await letter(signer, 'news 2')]
  const inCbc = [await letter(signer, 'cbc 1'), await letter(signer, 'cbc 2'), await letter(signer, 'cbc 3')]
  const loose = await letter(signer, 'loose')
  await shell.filing({ do: 'file', hashes: inNews, folderId: news })
  await shell.filing({ do: 'file', hashes: inCbc, folderId: cbc })
  return { news, cbc, other, all: [...inNews, ...inCbc, loose], inNews, inCbc, loose, signer }
}

// The folders appear as soon as they are made, before anything is filed into
// them, so wait for the filing to show: only the loose letter is left at the top.
const settled = (lib: { loose: string }): Promise<void> =>
  expect.poll(async () => (await see()).letters, { timeout: 15_000 }).toEqual([lib.loose])

test('folders are listed with what is unread and what they hold, and can be walked', async () => {
  const lib = await library()

  // The top: every folder, then what is filed nowhere. The heading is everything.
  await settled(lib)
  let s = await see()
  expect(s.head).toBe('Feed · 6')
  expect(s.path).toBeNull()
  expect(s.folders).toEqual([
    { name: 'news', unread: 5, total: 5 },
    { name: 'other', unread: 0, total: 0 }
  ])
  expect(s.letters).toEqual([lib.loose])
  expect(await chromeEval<boolean>(`document.querySelector('[data-folder-id="${lib.other}"] .sh-feed-folder-unread').hidden`), 'no badge for nothing unread').toBe(true)
  await shot('feed-root')

  // Into news: its own letters, and the folder inside it.
  await enter(lib.news)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')
  s = await see()
  expect(s.head, 'what news holds, counting cbc').toBe('Feed · 5')
  expect(s.pathUnread).toBe('5 unread')
  expect(s.folders).toEqual([{ name: 'cbc', unread: 3, total: 3 }])
  expect([...s.letters].sort()).toEqual([...lib.inNews].sort())

  await enter(lib.cbc)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news/cbc')
  s = await see()
  expect(s.folders).toEqual([])
  expect([...s.letters].sort()).toEqual([...lib.inCbc].sort())
  await shot('feed-nested')

  // Reading one is counted all the way up.
  await shell.filing({ do: 'read', hashes: [lib.inCbc[0]], read: true })
  await expect.poll(async () => (await see()).pathUnread, { timeout: 15_000 }).toBe('2 unread')
  await up()
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')
  expect((await see()).folders).toEqual([{ name: 'cbc', unread: 2, total: 3 }])
  await up()
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBeNull()
  expect((await see()).folders[0]).toEqual({ name: 'news', unread: 4, total: 5 })

  // An empty folder says so, and how to fill it.
  await enter(lib.other)
  await expect.poll(() => chromeEval<string | null>(`document.querySelector('[data-testid=feed-empty]')?.textContent ?? null`), { timeout: 15_000 }).toMatch(/Nothing is filed here yet/)
})

test('Mine, To you, Replies and the find box look everywhere, and All comes back to where you were', async () => {
  const lib = await library()
  await settled(lib)
  await enter(lib.news)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')

  // The find box: all six of this author's letters, from every folder.
  const key = Buffer.from(lib.signer.pubkey).toString('hex')
  await chromeEval(`(() => { const i = document.querySelector('[data-testid=feed-who]'); i.value = '0x${key}'; i.dispatchEvent(new Event('input')) })()`)
  await expect.poll(async () => (await see()).letters.length, { timeout: 15_000 }).toBe(6)
  let s = await see()
  expect(s.folders, 'no folders in an answer').toEqual([])
  expect(s.path).toBeNull()
  expect(s.head).toMatch(/· 6$/)
  await chromeEval(`(() => { const i = document.querySelector('[data-testid=feed-who]'); i.value = ''; i.dispatchEvent(new Event('input')) })()`)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')

  // Replies is a question too; All returns to the folder.
  await scope('replies')
  await expect.poll(async () => (await see()).head, { timeout: 15_000 }).toBe('Replies · 0')
  s = await see()
  expect(s.folders).toEqual([])
  expect(s.path).toBeNull()
  await scope('all')
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')
})

test('a letter dropped on a folder is filed there, and the folder menu marks it all read', async () => {
  const lib = await library()
  await expect.poll(async () => (await see()).letters, { timeout: 15_000 }).toEqual([lib.loose])

  // Drag the loose letter onto "other".
  await chromeEval(`(() => {
    const item = document.querySelector('.sh-feed-list [data-thing="${lib.loose}"]')
    const folder = document.querySelector('[data-testid=feed-folder][data-folder-id="${lib.other}"]')
    const dt = new DataTransfer()
    item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
    folder.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
    folder.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })()`)
  await expect.poll(async () => (await see()).folders[1], { timeout: 15_000 }).toEqual({ name: 'other', unread: 1, total: 1 })
  expect((await see()).letters).toEqual([])
  expect((await shell.organizerRows()).find((r) => r.envelopeHash === lib.loose)!.folderId).toBe(lib.other)

  // Right-click news → mark everything in it as read: cbc's letters too.
  await shell.app.evaluate(async (electron) => {
    ;(electron.app as unknown as { __shell: { menuChoice: string | null } }).__shell.menuChoice = 'read'
  })
  await chromeEval(`document.querySelector('[data-testid=feed-folder][data-folder-id="${lib.news}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
  await expect.poll(async () => (await see()).folders[0], { timeout: 15_000 }).toEqual({ name: 'news', unread: 0, total: 5 })
  expect((await see()).folders[1], 'and nothing else').toEqual({ name: 'other', unread: 1, total: 1 })
})

test('the feed remembers its folder across a restart, and steps out of one that is deleted', async () => {
  const lib = await library()
  await settled(lib)
  await enter(lib.news)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')
  await enter(lib.cbc)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news/cbc')

  await shell.close()
  shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir } })
  await expect.poll(async () => (await see()).path, { timeout: 20_000 }).toBe('news/cbc')
  expect((await see()).letters.length).toBe(3)

  // Deleting the folder moves its letters up, and the feed goes with them.
  expect((await shell.filing({ do: 'folder-delete', id: lib.cbc })).ok).toBe(true)
  await expect.poll(async () => (await see()).path, { timeout: 15_000 }).toBe('news')
  const s = await see()
  expect(s.folders).toEqual([])
  expect(s.letters.length, 'cbc’s three joined the two in news').toBe(5)
})

test('a rule that files arriving news shows up as an unread count on its folder', async () => {
  const crier = ethSigner(secp256k1.utils.randomSecretKey())
  const news = (await shell.filing({ do: 'folder-create', name: 'news' })).folder.id as number
  const key = Buffer.from(crier.pubkey).toString('hex')
  expect((await shell.filing({ do: 'rule-save', kind: 'sender', scheme: 'eth-eip191', value: key, folderId: news, tags: [] })).ok).toBe(true)
  for (let i = 0; i < 4; i++) await letter(crier, `headline ${i}`)
  await letter(ethSigner(secp256k1.utils.randomSecretKey()), 'from someone else')

  await expect.poll(async () => (await see()).folders, { timeout: 15_000 }).toEqual([{ name: 'news', unread: 4, total: 4 }])
  const s = await see()
  expect(s.head).toBe('Feed · 5')
  expect(s.letters.length, 'only the other letter is left at the top').toBe(1)
})
