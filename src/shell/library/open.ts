import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { CasStore, EphemeralStore } from '../../main/store.js'
import { Library, type LibraryOptions } from './index.js'

/** The library as the desktop app keeps it: a SQLite file and a folder of blobs. */
export function openLibrary(dir: string, opts: LibraryOptions = {}): Library {
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, 'index.sqlite'))
  return new Library({ db, blobs: new CasStore(dir), sealed: new EphemeralStore() }, opts)
}
