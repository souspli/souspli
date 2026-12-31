import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { AttachmentStore } from './attachments.js'

// ── Attachment stores ────────────────────────────────────────────────────────
// Bytes behind the `att/<name>` route live in one of two stores, both
// shell-controlled and read-only to the thing:
//
//   CasStore       — the persistent, content-addressed on-disk store
//                    (`<dir>/blobs/<hex-hash>`). Public things only.
//   EphemeralStore — an in-memory map scoped to a cage's lifetime. Sealed
//                    things ONLY serve from here: their decrypted attachments
//                    must never touch the persistent CAS, or we would silently
//                    write someone's private bytes to disk in the clear.
//
// Integrity is verified at ADMISSION (spec §8.1 step 8), before any byte
// reaches a cage. The stores are keyed by hash and the thing cannot write to
// either, so serving does not re-hash. Local malware editing the CAS is out of
// scope — if local disk is compromised the game is already over.

export type { AttEntry, AttachmentStore, AttachmentTable } from './attachments.js'

/** The most `readAll` will bring into memory. Past this a blob is read as a
 *  stream (`read`) or in place (`pathOf`), or not at all. */
export const READ_ALL_MAX = 512 * 1024 * 1024

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Reject anything that is not a plain lowercase-hex sha256 before it goes
 *  anywhere near a path join. The CAS never sees thing-controlled input (the
 *  handler resolves names via the attachment table first), but the store
 *  refuses malformed keys on principle. */
const HEX_HASH = /^[0-9a-f]{64}$/

export class CasStore implements AttachmentStore {
  private readonly blobsDir: string

  constructor(dir: string) {
    this.blobsDir = join(dir, 'blobs')
    mkdirSync(this.blobsDir, { recursive: true })
    // One process per store (the single-instance lock), so any temporary
    // file here is from a write that was killed.
    this.sweepTemp()
  }

  /** Admission-side write: content-addressed, idempotent. Returns the hash.
   *
   *  All or nothing: the bytes go to a temporary name and are renamed into
   *  place, so a process killed mid-write (a power cut, or an installer
   *  closing every copy of the app) leaves no blob at all rather than a
   *  truncated one under the hash of the whole -- which, since a blob that
   *  exists is never written again, would stay broken for good. A blob of
   *  the wrong size, left by a version without this, is rewritten. */
  put(bytes: Uint8Array): string {
    const hash = sha256Hex(bytes)
    const path = join(this.blobsDir, hash)
    let size = -1
    try {
      size = statSync(path).size
    } catch {
      /* absent */
    }
    if (size !== bytes.length) {
      const tmp = join(this.blobsDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
      try {
        writeFileSync(tmp, bytes)
        renameSync(tmp, path)
      } finally {
        rmSync(tmp, { force: true })
      }
    }
    return hash
  }

  /** Where a blob is, or would be. For reading a big one in place. */
  pathOf(hashHex: string): string | null {
    return HEX_HASH.test(hashHex) ? join(this.blobsDir, hashHex) : null
  }

  /** A name in this store's folder for a blob being written from a stream.
   *  Give it to `adopt` once its hash is known, or remove it. Swept at the
   *  next start if the process dies first. */
  tempPath(): string {
    return join(this.blobsDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  }

  /**
   * Put a file in the store under `hashHex`, which the CALLER computed over
   * exactly those bytes as it wrote them. Renamed into place, so as with `put`
   * there is a whole blob or none. False if the store already had it (the
   * file is then removed). A file from another disk is copied, then removed.
   */
  async adopt(file: string, hashHex: string, size: number): Promise<boolean> {
    if (!HEX_HASH.test(hashHex)) throw new Error('bad hash')
    const path = join(this.blobsDir, hashHex)
    let had = -1
    try {
      had = statSync(path).size
    } catch {
      /* absent */
    }
    if (had === size) {
      await rm(file, { force: true })
      return false
    }
    try {
      await rename(file, path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
      const tmp = this.tempPath()
      try {
        await copyFile(file, tmp)
        await rename(tmp, path)
      } finally {
        await rm(tmp, { force: true })
      }
      await rm(file, { force: true })
    }
    return true
  }

  /** Remove temporary files a killed write left behind. */
  private sweepTemp(): void {
    try {
      for (const n of readdirSync(this.blobsDir)) if (n.startsWith('.tmp-')) rmSync(join(this.blobsDir, n), { force: true })
    } catch {
      /* nothing to sweep */
    }
  }

  has(hashHex: string): boolean {
    if (!HEX_HASH.test(hashHex)) return false
    return existsSync(join(this.blobsDir, hashHex))
  }

  read(hashHex: string, start: number, end: number): ReadableStream<Uint8Array> | null {
    if (!HEX_HASH.test(hashHex)) return null
    const path = join(this.blobsDir, hashHex)
    let size: number
    try {
      size = statSync(path).size
    } catch {
      return null
    }
    if (start < 0 || end >= size || start > end) return null
    const nodeStream = createReadStream(path, { start, end })
    return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>
  }

  /** Read a whole blob into memory by hex hash, or null if absent. For the
   *  library/mount path (small blobs like the program and manifest). */
  readAll(hashHex: string): Uint8Array | null {
    if (!HEX_HASH.test(hashHex)) return null
    const path = join(this.blobsDir, hashHex)
    try {
      // A blob too big to hold is not read whole: the caller gets "absent" and
      // says so, where the alternative is the process running out of memory.
      if (statSync(path).size > READ_ALL_MAX) return null
      return new Uint8Array(readFileSync(path))
    } catch {
      return null
    }
  }

  /** Remove a blob (deletion/GC path). Idempotent; false if it was absent. */
  /** How big a blob is, without reading it; null if absent. */
  size(hashHex: string): number | null {
    if (!HEX_HASH.test(hashHex)) return null
    try {
      return statSync(join(this.blobsDir, hashHex)).size
    } catch {
      return null
    }
  }

  /** Called when a blob is deleted, with its hash: for whoever keeps
   *  something beside it (a link it is being served through). */
  onDelete: ((hashHex: string) => void) | null = null

  delete(hashHex: string): boolean {
    if (!HEX_HASH.test(hashHex)) return false
    try {
      rmSync(join(this.blobsDir, hashHex))
      this.onDelete?.(hashHex)
      return true
    } catch {
      return false
    }
  }

  /** Every stored blob hash. Small stores only (deletion scans, tests). */
  list(): string[] {
    try {
      return readdirSync(this.blobsDir).filter((n) => HEX_HASH.test(n))
    } catch {
      return []
    }
  }
}

export class EphemeralStore implements AttachmentStore {
  private readonly blobs = new Map<string, Uint8Array>()

  /** Admission-side write (decrypted sealed bytes). Returns the hash. */
  put(bytes: Uint8Array): string {
    const hash = sha256Hex(bytes)
    this.blobs.set(hash, bytes)
    return hash
  }

  /** Drop all decrypted bytes. Called when the cage is torn down so sealed
   *  plaintext does not outlive the thing that rendered it (1.3). */
  clear(): void {
    this.blobs.clear()
  }

  has(hashHex: string): boolean {
    return this.blobs.has(hashHex)
  }

  /** Read a whole blob into memory by hex hash, or null if absent. */
  readAll(hashHex: string): Uint8Array | null {
    return this.blobs.get(hashHex) ?? null
  }

  /** Remove one decrypted blob (deletion/GC path). */
  delete(hashHex: string): boolean {
    return this.blobs.delete(hashHex)
  }

  read(hashHex: string, start: number, end: number): ReadableStream<Uint8Array> | null {
    const bytes = this.blobs.get(hashHex)
    if (!bytes) return null
    if (start < 0 || end >= bytes.length || start > end) return null
    const slice = bytes.subarray(start, end + 1)
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice)
        controller.close()
      }
    })
  }
}
