import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { open, rm, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { readTarHeader, tarHeader } from '../format/index.js'
import type { CasStore } from '../main/store.js'

// ── A letter too big to hold ─────────────────────────────────────────────────
// A bundle is a tar: three small members (envelope, manifest, program) and one
// `blobs/<sha256>` member per attachment. The ordinary path reads all of it
// into memory, which stops being possible somewhere past a few hundred
// megabytes. This is the other path, for a bundle that is a FILE:
//
//   scan    walk the tar's headers. Nothing but 512-byte blocks is read, and
//           the three small members.
//   place   read the file once, start to end. Every byte goes through the
//           hash of the whole bundle; an attachment's bytes also go through a
//           hash of their own and into a temporary file in the blob store.
//           An attachment whose bytes do not hash to its name stops
//           everything.
//
// What comes out is what admission needs to finish the job without the bytes:
// the small members, and the set of attachment hashes that were CHECKED here.
// The signature, the manifest and the program are verified by the same code,
// in the same isolated process, as for any other letter.
//
// Desktop only. Nothing here decodes CBOR or trusts a word of the file beyond
// tar's own framing, and that is bounded: so many entries, so many bytes.

export class BigBundleError extends Error {
  override name = 'BigBundleError'
}

export interface BigLimits {
  /** The whole file. */
  maxBundleBytes: number
  /** How many members a bundle may have. */
  maxEntries: number
  /** Each of envelope.cbor, manifest.cbor and program: these ARE read into memory. */
  maxSmallBytes: number
}

export interface TarMember {
  name: string
  /** Where its bytes start in the file. */
  offset: number
  size: number
}

export interface Scanned {
  size: number
  members: TarMember[]
  /** envelope.cbor, manifest.cbor / manifest.enc, program / program.enc: whichever are there. */
  small: Map<string, Uint8Array>
  /** hex sha256 (by NAME, not yet checked) -> the member. */
  blobs: Map<string, TarMember>
}

const SMALL = new Set(['envelope.cbor', 'manifest.cbor', 'program', 'manifest.enc', 'program.enc'])
const BLOB = /^blobs\/([0-9a-f]{64})$/

/** Walk a tar file's headers. Throws BigBundleError on anything out of bounds or cut short. */
export async function scanBundle(path: string, limits: BigLimits): Promise<Scanned> {
  const size = (await stat(path)).size
  if (size > limits.maxBundleBytes) throw new BigBundleError('bundle exceeds max size')
  const fh = await open(path, 'r')
  try {
    const members: TarMember[] = []
    const small = new Map<string, Uint8Array>()
    const blobs = new Map<string, TarMember>()
    const header = new Uint8Array(512)
    let offset = 0
    while (offset + 512 <= size) {
      const { bytesRead } = await fh.read(header, 0, 512, offset)
      if (bytesRead !== 512) throw new BigBundleError('truncated tar header')
      let h: ReturnType<typeof readTarHeader>
      try {
        h = readTarHeader(header)
      } catch (e) {
        throw new BigBundleError((e as Error).message)
      }
      if (!h) break
      offset += 512
      if (offset + h.size > size) throw new BigBundleError('truncated tar entry')
      if (h.regular) {
        if (members.length >= limits.maxEntries) throw new BigBundleError('too many tar entries')
        const member = { name: h.name, offset, size: h.size }
        members.push(member)
        if (SMALL.has(h.name)) {
          if (h.size > limits.maxSmallBytes) throw new BigBundleError(`"${h.name}" is too large`)
          const bytes = new Uint8Array(h.size)
          const got = await fh.read(bytes, 0, h.size, offset)
          if (got.bytesRead !== h.size) throw new BigBundleError('truncated tar entry')
          small.set(h.name, bytes)
        } else {
          const m = BLOB.exec(h.name)
          if (m) blobs.set(m[1]!, member)
        }
      }
      offset += Math.ceil(h.size / 512) * 512
    }
    return { size, members, small, blobs }
  } finally {
    await fh.close()
  }
}

export interface Placed {
  /** sha256 of the whole file: its name in the seed store. */
  tarHash: string
  /** Attachment hashes checked against their bytes, all now in the blob store. */
  verified: Set<string>
  /** The ones this call put there (the rest were held already): what to take
   *  back if the letter is refused after all. */
  created: string[]
}

async function write(out: WriteStream, chunk: Uint8Array): Promise<void> {
  if (!out.write(chunk)) await once(out, 'drain')
}
/** Abandon a stream: what it still had queued fails, and that is expected. */
function abandon(out: WriteStream | null): void {
  if (!out) return
  out.on('error', () => undefined)
  out.destroy()
}
async function finish(out: WriteStream): Promise<void> {
  out.end()
  await once(out, 'close')
}

/**
 * Read the file once. Hash all of it, and hash and store each of `want`.
 *
 * `want` is the attachments the MANIFEST names, as found by `scanBundle`; a
 * blob member the manifest does not name is hashed into the whole and
 * otherwise ignored, as the ordinary path ignores it. `copyTo`, when given,
 * receives every byte: the caller's own copy of the bundle, for a file that
 * is somebody's to keep (a download is moved instead).
 *
 * On any failure nothing it wrote is left behind.
 */
export async function placeBundle(
  path: string,
  want: Map<string, TarMember>,
  cas: CasStore,
  opts: { copyTo?: string; onProgress?: (done: number) => void; signal?: { aborted: boolean } } = {}
): Promise<Placed> {
  const order = [...want.entries()].sort((a, b) => a[1].offset - b[1].offset)
  const whole = createHash('sha256')
  const verified = new Set<string>()
  const created: string[] = []
  const temps: string[] = []
  let copy: WriteStream | null = null
  let out: WriteStream | null = null
  try {
    if (opts.copyTo) copy = createWriteStream(opts.copyTo)
    let next = 0
    let current: { hex: string; member: TarMember; hash: ReturnType<typeof createHash>; tmp: string } | null = null
    let position = 0
    for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) {
      if (opts.signal?.aborted) throw new BigBundleError('stopped')
      whole.update(chunk)
      if (copy) await write(copy, chunk)
      let at = 0
      while (at < chunk.length) {
        const here = position + at
        if (!current) {
          const upcoming = order[next]
          if (!upcoming) break
          if (here < upcoming[1].offset) {
            // Not there yet: skip to its start, or to the end of this chunk.
            at += Math.min(chunk.length - at, upcoming[1].offset - here)
            continue
          }
          const tmp = cas.tempPath()
          temps.push(tmp)
          out = createWriteStream(tmp)
          current = { hex: upcoming[0], member: upcoming[1], hash: createHash('sha256'), tmp }
          next++
        }
        const end = current.member.offset + current.member.size
        const take = Math.min(chunk.length - at, end - here)
        if (take > 0) {
          const part = chunk.subarray(at, at + take)
          current.hash.update(part)
          await write(out!, part)
          at += take
        }
        if (position + at >= end) {
          await finish(out!)
          out = null
          if (current.hash.digest('hex') !== current.hex) throw new BigBundleError(`attachment ${current.hex.slice(0, 12)}… does not match its hash`)
          if (await cas.adopt(current.tmp, current.hex, current.member.size)) created.push(current.hex)
          verified.add(current.hex)
          current = null
        }
      }
      position += chunk.length
      opts.onProgress?.(position)
    }
    if (current || next < order.length) throw new BigBundleError('the file ended before its attachments did')
    if (copy) {
      await finish(copy)
      copy = null
    }
    return { tarHash: whole.digest('hex'), verified, created }
  } catch (e) {
    abandon(out)
    abandon(copy)
    for (const t of temps) await rm(t, { force: true }).catch(() => undefined)
    for (const h of created) cas.delete(h)
    if (opts.copyTo) await rm(opts.copyTo, { force: true }).catch(() => undefined)
    throw e
  }
}

// ── Writing one ──────────────────────────────────────────────────────────────

/** sha256 of a file, read as a stream. */
export async function hashFile(path: string): Promise<{ hex: string; bytes: Uint8Array; size: number }> {
  const h = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) {
    h.update(chunk)
    size += chunk.length
  }
  const digest = h.digest()
  return { hex: digest.toString('hex'), bytes: new Uint8Array(digest), size }
}

/**
 * Write a bundle to `out`: `head` (what buildBundle returned, given the big
 * attachments as `external`), then each file as its `blobs/<hex>` member,
 * read as a stream. `hex` and `size` are what `hashFile` said of the file; a
 * file that has changed size since is refused, and one that changed without
 * changing size makes a bundle no reader will admit.
 */
export async function writeBigBundle(out: string, head: Uint8Array, files: { hex: string; path: string; size: number }[]): Promise<number> {
  // A tar ends with two blocks of zeros: the head's are dropped, and written once at the very end.
  if (head.length < 1024 || head.length % 512 !== 0) throw new BigBundleError('not a bundle')
  const w = createWriteStream(out)
  let written = 0
  const put = async (b: Uint8Array): Promise<void> => {
    await write(w, b)
    written += b.length
  }
  try {
    await put(head.subarray(0, head.length - 1024))
    const seen = new Set<string>()
    for (const f of files) {
      if (seen.has(f.hex)) continue // the same bytes under two names are one member
      seen.add(f.hex)
      await put(tarHeader(`blobs/${f.hex}`, f.size))
      let n = 0
      for await (const chunk of createReadStream(f.path, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) {
        n += chunk.length
        if (n > f.size) break
        await put(chunk)
      }
      if (n !== f.size) throw new BigBundleError(`"${f.path}" changed while it was being read`)
      const pad = (512 - (f.size % 512)) % 512
      if (pad) await put(new Uint8Array(pad))
    }
    await put(new Uint8Array(1024))
    await finish(w)
    return written
  } catch (e) {
    abandon(w)
    await rm(out, { force: true }).catch(() => undefined)
    throw e
  }
}

/** Copy a file, hashing it on the way: one read. Nothing is left at `to` on failure. */
export async function copyAndHash(from: string, to: string, onProgress?: (done: number) => void): Promise<{ hex: string; size: number }> {
  const h = createHash('sha256')
  const out = createWriteStream(to)
  let size = 0
  try {
    for await (const chunk of createReadStream(from, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) {
      h.update(chunk)
      await write(out, chunk)
      size += chunk.length
      onProgress?.(size)
    }
    await finish(out)
    return { hex: h.digest('hex'), size }
  } catch (e) {
    abandon(out)
    await rm(to, { force: true }).catch(() => undefined)
    throw e
  }
}
