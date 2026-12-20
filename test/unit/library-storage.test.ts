import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { admitBundle, buildBundle, jsToCbor, parseBundle, toHex } from '../../src/format/index.js'
import { CasStore, EphemeralStore } from '../../src/main/store.js'
import { Library } from '../../src/shell/library/index.js'
import type { SqlDb } from '../../src/shell/library/storage.js'
import { ethSigner } from '../format/helpers.js'

// The library on a SQLite that is not better-sqlite3. That is the point of
// storage.ts: the phone apps bring their own, so the index and its rules must
// not lean on anything only the desktop's binding does. (It is also the only
// way these run here at all -- better-sqlite3 is built for Electron.)

interface NodeSqlite {
  prepare(sql: string): ReturnType<SqlDb['prepare']>
  exec(sql: string): void
  close(): void
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => NodeSqlite }

function openNodeSqlite(path: string): SqlDb {
  const db = new DatabaseSync(path)
  let depth = 0
  return {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => db.exec(sql),
    pragma: (source) => db.prepare(`PRAGMA ${source}`).all(),
    transaction: (fn) => () => {
      const [begin, commit, undo] = depth === 0 ? ['BEGIN', 'COMMIT', 'ROLLBACK'] : ['SAVEPOINT s', 'RELEASE s', 'ROLLBACK TO s; RELEASE s']
      db.exec(begin!)
      depth++
      try {
        fn()
        db.exec(commit!)
      } catch (e) {
        db.exec(undo!)
        throw e
      } finally {
        depth--
      }
    },
    close: () => db.close()
  }
}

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
})
