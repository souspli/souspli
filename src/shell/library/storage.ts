import type { AttachmentStore } from '../../main/attachments.js'

// ── What the library stands on ───────────────────────────────────────────────
// The index and its rules are the same wherever Souspli runs; the SQLite under
// them is not. The desktop app brings better-sqlite3 and a folder of blobs
// (open.ts). A phone brings SQLite compiled to WebAssembly. So the library asks
// for these, and imports neither.
//
// Everything here is SYNCHRONOUS, deliberately. Admission stores a letter in
// one step that nothing else can interleave with, and an async database would
// put a gap in the middle of each of them.

/** better-sqlite3's shape, cut down to what the library uses. */
export interface SqlStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqlDb {
  prepare(sql: string): SqlStatement
  exec(sql: string): unknown
  pragma(source: string): unknown
  /** Wraps `fn` so that calling it commits all of it, or, if it throws, none.
   *  Called inside another, it is part of that one. */
  transaction(fn: () => void): () => void
  close(): unknown
}

/** A content-addressed store the library can write: `put` returns the hash. */
export interface BlobStore extends AttachmentStore {
  put(bytes: Uint8Array): string
  /** How big a blob is, without reading it. A store that cannot say leaves this out. */
  size?(hashHex: string): number | null
  delete(hashHex: string): boolean
  list(): string[]
}

/** The same, for decrypted sealed content. In memory, and only there. */
export interface MemoryStore extends AttachmentStore {
  put(bytes: Uint8Array): string
  delete(hashHex: string): boolean
}

export interface LibraryStorage {
  db: SqlDb
  blobs: BlobStore
  sealed: MemoryStore
}
