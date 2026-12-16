import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'

// patches/webtorrent@*.patch, held to its purpose. A peer's encryption handshake
// can finish after the peer, or the torrent it belongs to, has been torn down.
// Peer.handshake() then read through a null (`swarm`, or the destroyed torrent's
// `client`), and the TypeError came out of a stream callback: an uncaught
// exception in the main process, shown to the user as a crash dialog.

interface Wire {
  emit(event: string): boolean
}
interface Peer {
  wire: Wire | null
  swarm: { destroyed: boolean; client: unknown } | null
  sentHandshake: boolean
  destroyed: boolean
  destroy(): void
}

async function outgoingPeer(): Promise<Peer> {
  // Not an exported path, so found on disk next to the package's entry point.
  const entry = createRequire(import.meta.url).resolve('webtorrent/package.json')
  const url = pathToFileURL(join(dirname(entry), 'lib', 'peer.js')).href
  const { default: PeerClass } = (await import(/* @vite-ignore */ url)) as {
    default: { createTCPOutgoingPeer(addr: string, swarm: unknown, groups: unknown, source: string, secure: number): Peer & { conn: unknown; onConnect(): void } }
  }
  const swarm = {
    infoHash: 'aa'.repeat(20),
    infoHashHash: 'bb'.repeat(20),
    destroyed: false,
    private: false,
    client: { dht: false, peerId: 'cc'.repeat(20) },
    wires: [],
    removePeer: () => {}
  }
  const groups = { down: { throttle: () => new PassThrough() }, up: { throttle: () => new PassThrough() } }
  const peer = PeerClass.createTCPOutgoingPeer('127.0.0.1:1', swarm, groups, 'manual', 1)
  peer.conn = new PassThrough()
  peer.onConnect()
  return peer
}

describe('a webtorrent peer whose encryption handshake finishes', () => {
  it('sends its handshake while it is alive', async () => {
    const peer = await outgoingPeer()
    peer.wire!.emit('crypto-handshake')
    expect(peer.sentHandshake).toBe(true)
    peer.destroy()
  })

  it('does nothing, rather than throwing, once it has been destroyed', async () => {
    const peer = await outgoingPeer()
    const wire = peer.wire!
    peer.destroy()
    expect(peer.swarm).toBeNull()
    expect(() => wire.emit('crypto-handshake')).not.toThrow()
    expect(peer.sentHandshake).toBe(false)
  })

  it('closes, rather than throwing, when its torrent has been destroyed under it', async () => {
    // What Torrent._destroy leaves behind for a peer missing from its map.
    const peer = await outgoingPeer()
    const wire = peer.wire!
    peer.swarm!.destroyed = true
    peer.swarm!.client = null
    expect(() => wire.emit('crypto-handshake')).not.toThrow()
    expect(peer.sentHandshake).toBe(false)
    expect(peer.destroyed).toBe(true)
  })
})
