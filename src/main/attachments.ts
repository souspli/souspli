// The shape of an attachment store, apart from store.ts, which is Node code:
// the library is typed against this and also runs where there is no Node.

/** One attachment's manifest row: name is the map key held by the caller. */
export interface AttEntry {
  /** Lowercase hex sha256 of the (plaintext) bytes. */
  hash: string
  mime: string
  size: number
}

/** name -> entry, from the admitted manifest's attachment table. */
export type AttachmentTable = Map<string, AttEntry>

export interface AttachmentStore {
  has(hashHex: string): boolean
  /**
   * Stream bytes [start, end] (inclusive) for a blob. Returns null if the
   * blob is not in the store. Callers pass a range already clamped to the
   * admitted size.
   */
  read(hashHex: string, start: number, end: number): ReadableStream<Uint8Array> | null
  /** Read a whole blob into memory by hex hash, or null if absent. */
  readAll(hashHex: string): Uint8Array | null
}
