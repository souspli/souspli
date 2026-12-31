import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── Sharing a letter too big for memory ──────────────────────────────────────
// Past a size (64 MB; lowered here so three megabytes will do) a letter is
// served to peers from the seed store's own file, through a hard link that
// carries the letter's file name. Nothing about it may differ from outside:
// the same magnet, the same bytes. Discovery is off, as in every test; the
// fetching app is pointed at the sharing one by address.

const NAMETAG = readFileSync(join(__dirname, '..', '..', 'samples', 'nametag.html'))
const BIG = { SHELL_BIG_FROM_BYTES: '100000' }
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const infoHashOf = (magnet: string): string => magnet.match(/btih:([0-9a-f]{40})/i)![1]!.toLowerCase()

type Hooks = {
  torrentPort: () => number
  transferAddPeer: (id: string, addr: string) => boolean
  fetch: (locator: string) => Promise<Record<string, unknown>>
  deleteThing: (h: string) => Promise<unknown>
}
/** How each big letter began being served in this run: from a torrent kept from last time, or built anew. */
const servedFromFile = (s: ShellHandle): Promise<{ saved: boolean; ok: boolean }[]> =>
  s.app.evaluate(async (e) =>
    (e.app as unknown as { __cage: { events: { type: string; saved?: boolean; ok?: boolean }[] } }).__cage.events
      .filter((x) => x.type === 'seed-from-file')
      .map((x) => ({ saved: x.saved === true, ok: x.ok === true }))
  )
const port = (s: ShellHandle): Promise<number> => s.app.evaluate(async (e) => (e.app as unknown as { __shell: Hooks }).__shell.torrentPort())

/** Fetch `magnet` in `into`, from the app listening on `from`. Resolves when the letter is held. */
async function fetchFrom(into: ShellHandle, magnet: string, from: number, hash: string): Promise<void> {
  const started = await into.app.evaluate(async (e, m) => (e.app as unknown as { __shell: Hooks }).__shell.fetch(m), magnet)
  expect(started.status, JSON.stringify(started)).toBe('started')
  const id = started.transferId as string
  await expect
    .poll(
      async () => {
        await into.app.evaluate(async (e, a) => (e.app as unknown as { __shell: Hooks }).__shell.transferAddPeer(a.id, a.addr), { id, addr: `127.0.0.1:${from}` })
        return (await into.feed()).some((r) => r.envelopeHash === hash)
      },
      { timeout: 60_000, intervals: [500] }
    )
    .toBe(true)
}

test('a big letter is shared from its file: same magnet, fetched whole, resumed without hashing, gone when deleted', async () => {
  test.setTimeout(240_000)
  const film = new Uint8Array(3 * 1024 * 1024 + 77)
  for (let i = 0; i < film.length; i++) film[i] = (i * 31 + (i >> 9)) & 0xff
  const tar = await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), { type: 'nametag', program: new Uint8Array(NAMETAG), attachments: { film } })
  const tarHash = sha(tar)
  const dirs = ['a', 'b', 'c', 'm'].map((n) => mkdtempSync(join(tmpdir(), `shell-bigshare-${n}-`)))
  const [dirA, dirB, dirC, dirM] = dirs as [string, string, string, string]
  const serving = join(dirA, 'seeds', 'serving')
  try {
    // What the magnet is when the letter is shared the ordinary way, from memory.
    let memMagnet: string
    {
      const m = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dirM } })
      try {
        const hash = (await m.ingest(tar)).envelopeHash as string
        memMagnet = (await m.seedStart(hash)).magnet as string
      } finally {
        await m.app.close()
      }
    }

    let hash: string
    let magnet: string
    let a = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dirA, ...BIG } })
    try {
      const outcome = await a.ingest(tar)
      expect(outcome.status).toBe('valid')
      hash = outcome.envelopeHash as string
      const started = await a.seedStart(hash)
      expect(started.error ?? null).toBeNull()
      magnet = started.magnet as string
      expect(infoHashOf(magnet)).toBe(infoHashOf(memMagnet))
      // Served through a link beside the store: the same file, not a copy.
      const [name] = readdirSync(join(serving, tarHash))
      expect(name).toMatch(/^nametag-[0-9a-f]{8}\.thing$/)
      expect(statSync(join(serving, tarHash, name!)).ino).toBe(statSync(join(dirA, 'seeds', 'blobs', tarHash)).ino)
      expect(existsSync(join(serving, `${tarHash}.torrent`))).toBe(true)
      expect(await servedFromFile(a)).toEqual([{ saved: false, ok: true }])

      // Stopped and shared again at once: the link made for the second share
      // is not swept away by the first one's clearing up.
      expect((await a.seedStop(hash)).stopped).toBe(true)
      expect((await a.seedStart(hash)).magnet).toBe(magnet)
      await new Promise((r) => setTimeout(r, 1500))
      expect(readdirSync(join(serving, tarHash))).toEqual([name])
      expect(existsSync(join(serving, `${tarHash}.torrent`))).toBe(true)

      // Another app fetches it, and admits it from the file the download wrote.
      const b = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dirB, ...BIG } })
      try {
        await expect.poll(() => port(a)).toBeGreaterThan(0)
        await fetchFrom(b, magnet, await port(a), hash)
        expect(sha(readFileSync(join(dirB, 'seeds', 'blobs', tarHash)))).toBe(tarHash)
        expect(statSync(join(dirB, 'library', 'blobs', sha(film))).size).toBe(film.length)
        // Nothing of the download is left where it was written.
        await expect.poll(() => (existsSync(join(dirB, 'downloads')) ? readdirSync(join(dirB, 'downloads')) : [])).toEqual([])
        expect((await b.transfers()).downloads).toEqual([])
      } finally {
        await b.app.close()
      }
    } finally {
      await a.app.close()
    }
    // The stored bundle is as it was: being served did not touch it.
    expect(sha(readFileSync(join(dirA, 'seeds', 'blobs', tarHash)))).toBe(tarHash)

    // Started again, it is served from the torrent kept beside it -- and what
    // is served that way is still the letter: a third app fetches it whole.
    a = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dirA, ...BIG } })
    try {
      await expect.poll(async () => (await a.seedStatus()).map((s) => s.magnet), { timeout: 20_000 }).toEqual([magnet])
      expect(await servedFromFile(a)).toEqual([{ saved: true, ok: true }])
      const c = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dirC, ...BIG } })
      try {
        await expect.poll(() => port(a)).toBeGreaterThan(0)
        await fetchFrom(c, magnet, await port(a), hash)
        expect(sha(readFileSync(join(dirC, 'seeds', 'blobs', tarHash)))).toBe(tarHash)
      } finally {
        await c.app.close()
      }
      // Deleted: the link goes with the bundle, or the bytes would stay on disk.
      await a.app.evaluate(async (e, h) => (e.app as unknown as { __shell: Hooks }).__shell.deleteThing(h), hash)
      expect(existsSync(join(dirA, 'seeds', 'blobs', tarHash))).toBe(false)
      await expect.poll(() => readdirSync(serving)).toEqual([])
      expect(await a.seedStatus()).toEqual([])
    } finally {
      await a.app.close()
    }
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
})
