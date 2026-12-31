import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import { admitBundle, buildBundle, jsToCbor, packBundle, parseBundle, readTarHeader, tarHeader, toHex } from '../../src/format/index.js'
import { CasStore } from '../../src/main/store.js'
import { BigBundleError, hashFile, placeBundle, scanBundle, writeBigBundle, type BigLimits } from '../../src/shell/big-bundle.js'
import { ethSigner } from '../format/helpers.js'

// A letter too big to hold in memory is admitted from a file: its members are
// found by walking the tar, and its attachments are hashed as they are copied
// into the blob store. These hold that path to the same answers the in-memory
// one gives, on bundles small enough to check both ways.

const ada = ethSigner(new Uint8Array(32).fill(7))
const program = new TextEncoder().encode('<!doctype html><p>hi</p>')
const limits: BigLimits = { maxBundleBytes: 64 * 1024 * 1024, maxEntries: 1024, maxSmallBytes: 1024 * 1024 }
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
// Megabytes of bytes that are not all alike, made quickly: this file runs under coverage in CI.
const noise = (n: number, seed: number): Uint8Array => {
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed * 17 + (i >> 8)) & 0xff
  return out
}

describe('a bundle read from a file', () => {
  let dir: string
  let cas: CasStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'big-bundle-'))
    cas = new CasStore(join(dir, 'store'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Sizes chosen to straddle the 4 MiB read: one attachment inside a chunk,
  // one across a boundary, one empty, one a single byte.
  const parts = { film: noise(5 * 1024 * 1024 + 123, 1), still: noise(70_000, 2), empty: new Uint8Array(0), dot: noise(1, 3) }
  async function bundle(): Promise<{ path: string; tar: Uint8Array }> {
    const tar = await buildBundle(ada, {
      program,
      type: 'article',
      args: jsToCbor({ title: 'Big' }),
      attachments: new Map(Object.entries(parts).map(([name, bytes]) => [name, { bytes, mime: 'application/octet-stream' }]))
    })
    const path = join(dir, 'letter.thing')
    writeFileSync(path, tar)
    return { path, tar }
  }
  const leftovers = (): string[] => readdirSync(join(dir, 'store', 'blobs'))

  it('finds the same members the in-memory parser does', async () => {
    const { path, tar } = await bundle()
    const scanned = await scanBundle(path, limits)
    const whole = parseBundle(tar)
    expect(scanned.size).toBe(tar.length)
    expect(scanned.small.get('envelope.cbor')).toEqual(whole.envelope)
    expect(scanned.small.get('manifest.cbor')).toEqual(whole.manifest)
    expect(scanned.small.get('program')).toEqual(whole.program)
    expect([...scanned.blobs.keys()].sort()).toEqual([...whole.blobs.keys()].sort())
    for (const [hex, m] of scanned.blobs) expect(sha(tar.subarray(m.offset, m.offset + m.size)), hex).toBe(hex)
  })

  it('hashes the whole file and each attachment in one pass, and admission accepts what it checked', async () => {
    const { path, tar } = await bundle()
    const scanned = await scanBundle(path, limits)
    const copy = join(dir, 'copy.tar')
    const seen: number[] = []
    const placed = await placeBundle(path, scanned.blobs, cas, { copyTo: copy, onProgress: (n) => seen.push(n) })
    expect(placed.tarHash).toBe(sha(tar))
    expect(readFileSync(copy).equals(Buffer.from(tar))).toBe(true)
    expect(seen.at(-1)).toBe(tar.length)
    // The same bytes under two names are one blob; each is in the store whole.
    expect([...placed.verified].sort()).toEqual(Object.values(parts).map(sha).sort())
    expect(placed.created.sort()).toEqual([...placed.verified].sort())
    for (const bytes of Object.values(parts)) expect(statSync(join(dir, 'store', 'blobs', sha(bytes))).size).toBe(bytes.length)
    expect(leftovers().filter((n) => n.startsWith('.tmp-'))).toEqual([])

    // The small members alone, with the hashes that were checked: valid, and
    // the attachments it did not see are not in its result.
    const head = parseBundle(packBundle({ envelope: scanned.small.get('envelope.cbor')!, manifest: scanned.small.get('manifest.cbor')!, program: scanned.small.get('program')! }))
    const result = admitBundle(head, { external: placed.verified })
    expect(result.status).toBe('valid')
    if (result.status === 'valid') {
      expect(toHex(result.envelopeHash)).toBe(toHex((admitBundle(parseBundle(tar)) as { envelopeHash: Uint8Array }).envelopeHash))
      expect(result.attachments.size).toBe(0)
      expect([...result.manifest.att.keys()].sort()).toEqual(Object.keys(parts).sort())
    }
    // Without them it is what it always was: a bundle missing its attachments.
    expect(admitBundle(head)).toMatchObject({ status: 'invalid', reason: expect.stringContaining('missing from bundle') })
    expect(admitBundle(head, { external: new Set([sha(parts.still)]) })).toMatchObject({ status: 'invalid' })

    // Again: everything is held already, so nothing is created.
    const again = await placeBundle(path, scanned.blobs, cas)
    expect(again.created).toEqual([])
    expect(again.tarHash).toBe(placed.tarHash)
  })

  it('refuses an attachment whose bytes do not match its name, and leaves nothing behind', async () => {
    const { path, tar } = await bundle()
    const scanned = await scanBundle(path, limits)
    const film = scanned.blobs.get(sha(parts.film))!
    const bad = Uint8Array.from(tar)
    bad[film.offset + film.size - 5]! ^= 1
    writeFileSync(path, bad)
    const copy = join(dir, 'copy.tar')
    await expect(placeBundle(path, scanned.blobs, cas, { copyTo: copy })).rejects.toThrow(/does not match its hash/)
    expect(leftovers()).toEqual([])
    expect(() => statSync(copy)).toThrow()
  })

  it('refuses a file cut short, too big, or with too many members', async () => {
    const { path, tar } = await bundle()
    await expect(scanBundle(path, { ...limits, maxBundleBytes: 1000 })).rejects.toThrow(BigBundleError)
    await expect(scanBundle(path, { ...limits, maxEntries: 3 })).rejects.toThrow(/too many/)
    await expect(scanBundle(path, { ...limits, maxSmallBytes: 4 })).rejects.toThrow(/too large/)
    const scanned = await scanBundle(path, limits)
    writeFileSync(path, tar.subarray(0, tar.length - 3 * 1024 * 1024))
    await expect(scanBundle(path, limits)).rejects.toThrow(/truncated/)
    await expect(placeBundle(path, scanned.blobs, cas)).rejects.toThrow(/ended before/)
    expect(leftovers()).toEqual([])
  })
})

describe('a bundle written from files', () => {
  it('is byte for byte the bundle the in-memory builder makes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'big-write-'))
    try {
      const film = noise(4 * 1024 * 1024 + 9, 5)
      const still = noise(1000, 6)
      writeFileSync(join(dir, 'film.bin'), film)
      const common = { program, type: 'article', args: jsToCbor({ title: 'Big' }), created: 1_800_000_000 }
      const whole = await buildBundle(ada, {
        ...common,
        attachments: new Map([
          ['still', { bytes: still, mime: 'image/png' }],
          ['film', { bytes: film, mime: 'video/mp4' }]
        ])
      })
      const hashed = await hashFile(join(dir, 'film.bin'))
      expect(hashed).toMatchObject({ hex: sha(film), size: film.length })
      const head = await buildBundle(ada, {
        ...common,
        attachments: new Map([['still', { bytes: still, mime: 'image/png' }]]),
        external: new Map([['film', { h: hashed.bytes, n: hashed.size, mime: 'video/mp4' }]])
      })
      const out = join(dir, 'out.thing')
      expect(await writeBigBundle(out, head, [{ hex: hashed.hex, path: join(dir, 'film.bin'), size: hashed.size }])).toBe(whole.length)
      const written = new Uint8Array(readFileSync(out))
      expect(admitBundle(parseBundle(written)).status).toBe('valid')
      expect(toHex((admitBundle(parseBundle(written)) as { envelopeHash: Uint8Array }).envelopeHash)).toBe(toHex((admitBundle(parseBundle(whole)) as { envelopeHash: Uint8Array }).envelopeHash))
      // A file that changed size since it was hashed is refused, and no half-written bundle is left.
      writeFileSync(join(dir, 'film.bin'), film.subarray(0, 100))
      await expect(writeBigBundle(out, head, [{ hex: hashed.hex, path: join(dir, 'film.bin'), size: hashed.size }])).rejects.toThrow(/changed/)
      expect(() => statSync(out)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('tar headers', () => {
  it('are what they always were for an ordinary size', () => {
    const h = tarHeader('blobs/' + 'ab'.repeat(32), 1234)
    expect(new TextDecoder().decode(h.subarray(124, 136))).toBe('00000002322\0')
    expect(readTarHeader(h)).toEqual({ name: 'blobs/' + 'ab'.repeat(32), size: 1234, regular: true })
  })
  it('carry a size past 8 GiB in twelve digits', () => {
    const ten = 10 * 1024 * 1024 * 1024
    const h = tarHeader('blobs/x', ten)
    expect(new TextDecoder().decode(h.subarray(124, 136))).toBe(ten.toString(8))
    expect(readTarHeader(h)!.size).toBe(ten)
    // The field after it is intact.
    expect(new TextDecoder().decode(h.subarray(136, 148))).toBe('00000000000\0')
    expect(() => tarHeader('x', 8 ** 12)).toThrow()
  })
  it('end an archive with a block of zeros', () => {
    expect(readTarHeader(new Uint8Array(512))).toBeNull()
  })
})
