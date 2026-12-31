import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { admitBundle, buildBundle, jsToCbor, parseBundle, toHex } from '../../src/format/index.js'
import { CasStore, EphemeralStore } from '../../src/main/store.js'
import { Library } from '../../src/shell/library/index.js'
import { ethSigner } from '../format/helpers.js'
import { openNodeSqlite } from './node-sqlite.js'

// The library on a SQLite that is not better-sqlite3. That is the point of
// storage.ts: the phone apps bring their own, so the index and its rules must
// not lean on anything only the desktop's binding does. (It is also the only
// way these run here at all -- better-sqlite3 is built for Electron.)

const ada = ethSigner(new Uint8Array(32).fill(7))
const program = new TextEncoder().encode('<!doctype html><p>hi</p>')

async function letter(type: string, args: Record<string, unknown>, created = 1_700_000_000) {
  const r = admitBundle(parseBundle(await buildBundle(ada, { program, type, args: jsToCbor(args), created })))
  if (r.status !== 'valid') throw new Error(`not admitted: ${r.status}`)
  return r
}

describe('the library on another SQLite', () => {
  let dir: string
  let library: Library
  const open = (): Library =>
    new Library({ db: openNodeSqlite(join(dir, 'index.sqlite')), blobs: new CasStore(dir), sealed: new EphemeralStore() })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'library-'))
    library = open()
  })
  afterEach(() => {
    library.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a letter, once, and still has it after a restart', async () => {
    const post = await letter('post', { title: 'Hello' })
    expect(library.store(post, 1000).inserted).toBe(true)
    expect(library.store(post, 2000).inserted).toBe(false)
    library.close()
    library = open()
    const [row, ...rest] = library.feed({})
    expect(rest).toEqual([])
    expect(row).toMatchObject({ envelopeHash: toHex(post.envelopeHash), type: 'post', title: 'Hello', receivedAt: 1000, read: false })
    expect(library.load(row!.envelopeHash)?.program).toEqual(program)
  })

  it('deletes many letters as one act, keeping what the rest still use', async () => {
    const kept = await letter('post', { title: 'Kept' })
    library.store(kept, 1)
    const doomed: string[] = []
    for (let i = 0; i < 60; i++) {
      const r = await letter('post', { title: `Gone ${i}` }, 1_700_000_100 + i)
      library.store(r, 2 + i)
      doomed.push(toHex(r.envelopeHash))
    }
    const blobs = new CasStore(dir)
    const before = blobs.list().length
    // Reckoning what is left unused reads every remaining manifest: once for
    // the lot, not once per letter (which is what froze the app).
    const manifestReads = vi.spyOn(CasStore.prototype, 'readAll')
    const gone = library.deleteMany([...doomed, doomed[0]!, 'f'.repeat(64)])
    const reads = manifestReads.mock.calls.length
    manifestReads.mockRestore()
    expect(gone.sort()).toEqual([...doomed].sort())
    expect(reads).toBeLessThan(doomed.length * 3)
    expect(library.feed({}).map((r) => r.title)).toEqual(['Kept'])
    // Each one's manifest is gone; the program they shared with the kept one is not.
    expect(blobs.list().length).toBe(before - doomed.length)
    expect(library.load(toHex(kept.envelopeHash))?.program).toEqual(program)
    expect(library.deleteMany(doomed)).toEqual([])
    // One at a time still works, and is the same thing.
    expect(library.delete(toHex(kept.envelopeHash))).toBe(true)
    expect(blobs.list()).toEqual([])
  })

  it('finds letters by who wrote them, quickly even when one author wrote most of them', { timeout: 120_000 }, async () => {
    const bea = ethSigner(new Uint8Array(32).fill(8))
    const by = async (signer: typeof ada, type: string, args: Record<string, unknown>, created: number) => {
      const r = admitBundle(parseBundle(await buildBundle(signer, { program, type, args: jsToCbor(args), created })))
      if (r.status !== 'valid') throw new Error('not admitted')
      library.store(r, created)
      return r
    }
    for (let i = 0; i < 1500; i++) await by(ada, 'article', { title: `Story ${i}` }, 1_700_000_000 + i)
    await by(bea, 'nametag', { name: 'Beatrice' }, 1_700_001_000)
    await by(bea, 'post', { title: 'From Bea' }, 1_700_001_001)
    const titles = (who: string): (string | null)[] => library.feed({ who, limit: 1000 }).map((r) => r.title ?? null).sort()
    // The name she gave herself finds everything of hers, and nothing of Ada's.
    expect(titles('beatr')).toEqual(['Beatrice', 'From Bea'])
    expect(library.feedCount({ who: 'beatr' })).toBe(2)
    expect(titles('nobody-by-this-name')).toEqual([])
    // A key fragment.
    const beaKey = library.feed({ who: 'beatr' })[0]!.authorKey
    expect(titles(`0x${beaKey.slice(0, 6)}`)).toEqual(['Beatrice', 'From Bea'])
    expect(titles(`${beaKey.slice(0, 4)}…${beaKey.slice(-4)}`)).toEqual(['Beatrice', 'From Bea'])
    // A wildcard is a character, not a wildcard.
    expect(titles('%')).toEqual([])
    // Each letter is looked up among the matching authors; the author's letters
    // are not read again for every letter (which took seconds at a few thousand).
    const t = performance.now()
    for (let i = 0; i < 20; i++) library.feed({ who: 'beatr', limit: 200 })
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('threads replies and counts the latest vote', async () => {
    const post = await letter('post', { title: 'Hello' })
    const root = toHex(post.envelopeHash)
    library.store(post, 1000)
    library.store(await letter('comment', { replyTo: root, body: 'hi' }), 1001)
    library.store(await letter('vote', { votesOn: root, dir: 1 }, 1_700_000_001), 1002)
    library.store(await letter('vote', { votesOn: root, dir: 0 }, 1_700_000_002), 1003)
    expect(library.thread(root).map((n) => n.row.type)).toContain('comment')
    expect(library.votesOn(root).filter((v) => v.dir > 0)).toEqual([])
  })

  it('forgets a deleted letter', async () => {
    const post = await letter('post', { title: 'Hello' })
    library.store(post, 1000)
    expect(library.delete(toHex(post.envelopeHash))).toBe(true)
    expect(library.count()).toBe(0)
  })

  it('hands out row ids that can be used', () => {
    const made = library.createFolder('Inbox', null, 1000)
    expect(made.ok).toBe(true)
    expect(library.folders()).toHaveLength(1)
  })

  it('files the workings of forums under _philately, once, and leaves your own arrangement alone', async () => {
    const vote = await letter('vote', { dir: 'up' })
    const tag = await letter('nametag', { name: 'Ada' })
    const post = await letter('article', { title: 'Hello' })
    const request = await letter('join-request', { why: 'please' })
    for (const r of [vote, tag, post, request]) library.store(r, 1)
    // A type you already file yourself is left to your rule.
    const mine = library.createFolder('asked', null, 1)
    if (!mine.ok) throw new Error(mine.error)
    library.saveRule({ kind: 'type', scheme: '', value: 'join-request', folderId: mine.folder.id, tags: [] }, 1)

    expect(library.ensurePhilately(2)).toBe(3)
    const path = (id: number | null): string => {
      const f = library.folders().find((x) => x.id === id)
      return f ? `${path(f.parentId)}/${f.name}` : ''
    }
    const where = (r: typeof vote): string => path(library.organizerRows().find((x) => x.envelopeHash === toHex(r.envelopeHash))?.folderId ?? null)
    // A vote is folded out of the inbox; in its folder it is listed and counted.
    const votes = library.folders().find((f) => f.name === 'votes')!
    expect(library.feed({ rollUp: true, folder: votes.id }).map((r) => r.envelopeHash)).toEqual([toHex(vote.envelopeHash)])
    expect(library.folderCounts().find((c) => c.folderId === votes.id)).toEqual({ folderId: votes.id, total: 1, unread: 1 })
    expect(library.feed({ rollUp: true, folder: null }).map((r) => r.type)).toEqual(['article'])
    expect(library.feed({ rollUp: true }).some((r) => r.type === 'vote'), 'not in answers asked of everything').toBe(false)
    expect(where(vote)).toBe('/_philately/votes')
    expect(where(tag)).toBe('/_philately/name tags')
    expect(where(post), 'something to read stays in the inbox').toBe('')
    expect(where(request)).toBe('/asked')
    expect(library.folders().map((f) => path(f.id)).sort()).toEqual([
      '/_philately',
      '/_philately/attestations',
      '/_philately/ballot votes',
      '/_philately/name tags',
      '/_philately/passport proofs',
      '/_philately/votes',
      '/asked'
    ])

    // What arrives later is filed as it arrives, by the rules that were made.
    const later = await letter('vote', { dir: 'down' }, 1_700_000_001)
    library.store(later, 3)
    expect(where(later)).toBe('/_philately/votes')

    // Once: folders and rules removed afterwards are not made again.
    const top = library.folders().find((f) => f.name === '_philately')!
    for (const f of library.folders().filter((x) => x.parentId === top.id)) library.deleteFolder(f.id)
    library.deleteFolder(top.id)
    expect(library.ensurePhilately(4)).toBe(0)
    expect(library.folders().map((f) => f.name)).toEqual(['asked'])
  })
})
