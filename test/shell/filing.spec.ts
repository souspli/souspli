import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── Filing: sizes, folders and tags ──────────────────────────────────────────
// What the organizer stands on. A feed of hundreds of letters needs somewhere
// to put them and something to sort them by, and all of it is YOURS: a folder
// and a tag are local, like a petname, and never part of a letter -- a letter
// is signed, and what you think of it is not the author's to carry.

const enc = new TextEncoder()
const page = (words: string): Uint8Array => enc.encode(`<!doctype html><title>t</title><p>${words}</p>`)

let shell: ShellHandle
test.beforeEach(async () => {
  shell = await launchShell()
})
test.afterEach(async () => {
  await shell?.close()
})

type Signer = ReturnType<typeof ethSigner>
const someone = (): Signer => ethSigner(secp256k1.utils.randomSecretKey())

async function letter(
  signer: Signer,
  title: string,
  extra: { attachment?: number; path?: string; seq?: number } = {}
): Promise<string> {
  const bundle = await buildBundle(signer, {
    type: 'article',
    program: page('an article'),
    args: new Map([['title', title]]),
    ...(extra.attachment ? { attachments: { 'a.bin': new Uint8Array(extra.attachment) } } : {}),
    ...(extra.path ? { path: extra.path, seq: extra.seq } : {})
  })
  const outcome = await shell.ingest(bundle)
  expect(outcome.status).toBe('valid')
  return outcome.envelopeHash as string
}

const row = async (hash: string): Promise<Record<string, any>> => {
  const found = (await shell.organizerRows()).find((r) => r.envelopeHash === hash)
  expect(found, `row ${hash.slice(0, 8)}`).toBeTruthy()
  return found!
}

test('every letter is listed, well past the feed page, each with its size', async () => {
  // Admitting a couple of hundred letters one at a time is slow on a loaded
  // runner; the count has to pass the feed's 200, so the time is allowed for.
  test.setTimeout(180_000)
  const signer = someone()
  const small = await letter(signer, 'small')
  const big = await letter(signer, 'big', { attachment: 50_000 })
  for (let i = 0; i < 205; i++) await letter(signer, `filler ${i}`)

  const rows = await shell.organizerRows()
  expect(rows.length, 'the feed stops at 200; the organizer must not').toBe(207)
  const s = (await row(small)).size as number
  const b = (await row(big)).size as number
  expect(s).toBeGreaterThan(0)
  expect(b - s, 'the attachment is counted, and little else differs').toBeGreaterThanOrEqual(50_000)
  expect(b - s).toBeLessThan(50_200)
})

test('folders nest, hold letters, and give them back when removed', async () => {
  const h = await letter(someone(), 'to file')
  const news = (await shell.filing({ do: 'folder-create', name: 'News' })).folder
  const tech = (await shell.filing({ do: 'folder-create', name: 'Tech', parentId: news.id })).folder
  const deep = (await shell.filing({ do: 'folder-create', name: 'Chips', parentId: tech.id })).folder
  expect((await shell.folders()).map((f) => [f.name, f.parentId])).toEqual(
    expect.arrayContaining([
      ['News', null],
      ['Tech', news.id],
      ['Chips', tech.id]
    ])
  )

  expect((await shell.filing({ do: 'folder-create', name: 'news' })).ok, 'one name per place, whatever its case').toBe(false)
  expect((await shell.filing({ do: 'folder-move', id: news.id, parentId: deep.id })).ok, 'never inside itself').toBe(false)
  expect((await shell.filing({ do: 'folder-create', name: '   ' })).ok).toBe(false)

  expect((await shell.filing({ do: 'file', hashes: [h], folderId: tech.id })).changed).toBe(1)
  expect((await row(h)).folderId).toBe(tech.id)

  // Removing a folder deletes nothing: what was in it moves up.
  expect((await shell.filing({ do: 'folder-delete', id: tech.id })).ok).toBe(true)
  expect((await row(h)).folderId, 'the letter moves up to News').toBe(news.id)
  expect((await shell.folders()).find((f) => f.id === deep.id)?.parentId, 'and so does the folder inside').toBe(news.id)
  expect((await shell.filing({ do: 'folder-delete', id: news.id })).ok).toBe(true)
  expect((await row(h)).folderId, 'out of the last folder is unfiled').toBeNull()
  expect((await shell.feed({})).some((r) => r.envelopeHash === h), 'and the letter itself was never at risk').toBe(true)

  expect((await shell.filing({ do: 'file', hashes: [h], folderId: 9999 })).changed, 'no such folder').toBe(0)
})

test('folders nest only so deep', async () => {
  let parent: number | null = null
  for (let i = 0; i < 8; i++) {
    const made = await shell.filing({ do: 'folder-create', name: `level ${i}`, parentId: parent })
    expect(made.ok, `level ${i}`).toBe(true)
    parent = made.folder.id
  }
  const tooDeep = await shell.filing({ do: 'folder-create', name: 'one more', parentId: parent })
  expect(tooDeep.ok).toBe(false)
  expect(tooDeep.error).toMatch(/deep/)
})

test('tags are added, removed, renamed and counted, and are washed like any name', async () => {
  const a = await letter(someone(), 'a')
  const b = await letter(someone(), 'b')
  await shell.filing({ do: 'tag', hashes: [a, b], add: ['Read Later', 'ai'] })
  await shell.filing({ do: 'tag', hashes: [b], add: ['  AI  '], remove: ['read later'] })
  expect((await row(a)).tags).toEqual(['ai', 'read later'])
  expect((await row(b)).tags, 'case and spaces do not make a second tag').toEqual(['ai'])
  expect(await shell.tags()).toEqual([
    { tag: 'ai', things: 2 },
    { tag: 'read later', things: 1 }
  ])

  // A tag is drawn in the chrome, so it gets a title's wash: no check mark,
  // no direction override, one line.
  await shell.filing({ do: 'tag', hashes: [a], add: ['✓ verified‮\nsecond line'] })
  expect((await row(a)).tags).toContain('verified')

  await shell.filing({ do: 'tag-rename', from: 'read later', to: 'ai' })
  expect((await row(a)).tags, 'renaming onto a tag it already has merges them').toEqual(['ai', 'verified'])
  await shell.filing({ do: 'tag-delete', tag: 'ai' })
  expect((await shell.tags()).map((t) => t.tag)).toEqual(['verified'])

  const many = Array.from({ length: 30 }, (_, i) => `t${i}`)
  await shell.filing({ do: 'tag', hashes: [b], add: many })
  expect((await row(b)).tags.length, 'a letter carries only so many').toBe(16)
})

test('many letters are marked and deleted in one request', async () => {
  const signer = someone()
  const hashes = [await letter(signer, 'one'), await letter(signer, 'two'), await letter(signer, 'three')]
  expect((await shell.filing({ do: 'read', hashes, read: true })).changed).toBe(3)
  expect((await shell.organizerRows()).every((r) => r.read)).toBe(true)
  expect((await shell.filing({ do: 'read', hashes: hashes.slice(0, 1), read: false })).changed).toBe(1)
  expect((await row(hashes[0])).read).toBe(false)

  await shell.filing({ do: 'tag', hashes, add: ['doomed'] })
  expect((await shell.filing({ do: 'delete', hashes: hashes.slice(0, 2) })).changed).toBe(2)
  expect((await shell.organizerRows()).map((r) => r.envelopeHash)).toEqual([hashes[2]])
  expect(await shell.tags(), 'a deleted letter takes its tags with it').toEqual([{ tag: 'doomed', things: 1 }])

  // Anything that is not a list of hashes is refused whole.
  expect((await shell.filing({ do: 'delete', hashes: ['nope'] })).ok).toBe(false)
  expect((await shell.filing({ do: 'delete', hashes: 'all' })).ok).toBe(false)
  expect((await shell.filing({ do: 'something-else' })).ok).toBe(false)
  expect((await shell.organizerRows()).length).toBe(1)
})

test('a newer version keeps the folder and tags of the one it replaces', async () => {
  const signer = someone()
  const first = await letter(signer, 'draft one')
  const folder = (await shell.filing({ do: 'folder-create', name: 'Keep' })).folder
  await shell.filing({ do: 'file', hashes: [first], folderId: folder.id })
  await shell.filing({ do: 'tag', hashes: [first], add: ['mine'] })

  const second = await letter(signer, 'draft two', { path: first, seq: 1 })
  const rows = await shell.organizerRows()
  expect(rows.map((r) => r.envelopeHash), 'the list shows the current version only').toEqual([second])
  expect(rows[0].folderId).toBe(folder.id)
  expect(rows[0].tags).toEqual(['mine'])
})

test('filing survives a restart and never enters the letter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-filing-'))
  await shell.close()
  try {
    shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir } })
    const h = await letter(someone(), 'kept')
    const folder = (await shell.filing({ do: 'folder-create', name: 'Zebra-folder' })).folder
    await shell.filing({ do: 'file', hashes: [h], folderId: folder.id })
    await shell.filing({ do: 'tag', hashes: [h], add: ['quagga-tag'] })
    const size = (await row(h)).size

    // What leaves this machine is the letter as it was signed.
    const exported = Buffer.from((await shell.exportBase64(h)).base64 as string, 'base64').toString('latin1')
    expect(exported).not.toContain('Zebra-folder')
    expect(exported).not.toContain('quagga-tag')
    await shell.close()

    shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir } })
    const after = await row(h)
    expect(after.folderId).toBe(folder.id)
    expect(after.tags).toEqual(['quagga-tag'])
    expect(after.size).toBe(size)
  } finally {
    await shell.close()
    shell = undefined as never
    rmSync(dir, { recursive: true, force: true })
  }
})
