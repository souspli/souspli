import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'

// patches/webtorrent@*.patch, held to its second purpose. Another peer asks for
// a block with a `request` message, and the torrent answered by reading its
// store. Destroying a torrent drops the store, but a wire can still deliver a
// request it had already received. The read through null came out of a stream
// callback: an uncaught exception in the main process, shown to the user as a
// crash dialog.

interface Wire {
  emit(event: string, ...args: unknown[]): boolean
  destroy(): void
}
interface Torrent {
  store: unknown
  destroyed: boolean
  _onWire(wire: Wire, addr: string): void
  destroy(cb?: () => void): void
}
interface Client {
  seed(input: Uint8Array, opts: { name: string; path: string; announce: string[] }, onSeed: (t: Torrent) => void): Torrent
  destroy(cb?: () => void): void
}

const dirs: string[] = []
const clients: Client[] = []

async function torrentWithWire(): Promise<{ torrent: Torrent; wire: Wire }> {
  // Imported by path: the package ships no types, and its peer is found beside it.
  const entry = createRequire(import.meta.url).resolve('webtorrent/package.json')
  const { default: WebTorrent } = (await import(/* @vite-ignore */ pathToFileURL(join(dirname(entry), 'index.js')).href)) as {
    default: new (opts: Record<string, unknown>) => Client
  }
  const protocol = join(dirname(entry), '..', 'bittorrent-protocol', 'index.js')
  const { default: WireClass } = (await import(/* @vite-ignore */ pathToFileURL(protocol).href)) as { default: new () => Wire }

  const client = new WebTorrent({ dht: false, tracker: false, lsd: false, natUpnp: false, natPmp: false, utp: false })
  clients.push(client)
  const path = mkdtempSync(join(tmpdir(), 'souspli-wt-'))
  dirs.push(path)
  const torrent = await new Promise<Torrent>((seeding) => {
    client.seed(new TextEncoder().encode('a letter'), { name: 'letter', path, announce: [] }, seeding)
  })
  const wire = new WireClass()
  torrent._onWire(wire, '127.0.0.1:1')
  return { torrent, wire }
}

const request = (wire: Wire): Promise<Error | null> =>
  new Promise((resolve) => wire.emit('request', 0, 0, 8, (err: Error | null) => resolve(err)))

afterEach(async () => {
  for (const c of clients.splice(0)) await new Promise<void>((done) => c.destroy(() => done()))
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('a webtorrent torrent that is asked for a block', () => {
  it('answers from its store while it is alive', async () => {
    const { torrent, wire } = await torrentWithWire()
    expect(torrent.store).not.toBeNull()
    expect(await request(wire)).toBeNull()
    wire.destroy()
  })

  it('refuses, rather than throwing, once it has been destroyed', async () => {
    const { torrent, wire } = await torrentWithWire()
    await new Promise<void>((done) => torrent.destroy(() => done()))
    expect(torrent.store).toBeNull()
    expect(await request(wire)).toBeInstanceOf(Error)
    wire.destroy()
  })
})
