import { mkdirSync } from 'node:fs'
import { readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  loadWebTorrent,
  torrentDiscoveryOptions,
  type WebTorrentClient,
  type WebTorrentDownload,
  type WebTorrentSeed
} from '../transport/webtorrent.js'

// ── Torrents: downloads and seeds ────────────────────────────────────────────
// Serving admitted bundles to peers over BitTorrent, so a magnet link someone
// is handed actually resolves to something.
//
// This is the app's first DELIBERATE outbound exposure, and the shape reflects
// that:
//
//   • Opt-in per thing, off by default. Nothing seeds because it exists.
//   • What is seeded is the ORIGINAL admitted tar from the seed store — the
//     same bytes Share hands out — so the magnet resolves to exactly what was
//     signed, byte for byte.
//   • Seeding announces to the DHT. Anyone holding the magnet learns the IP of
//     whoever is serving it. For a SEALED thing the bytes stay encrypted, but
//     that you hold it does not: the chrome says so before the toggle.
//
// The fetch path builds a client per download and destroys it, which is right
// for a download and wrong here — a seed must stay up. So this holds ONE
// long-lived client, created lazily on the first seed so the shell still
// starts when webtorrent is missing or fails to load.

export interface SeedStatus {
  envelopeHash: string
  magnet: string
  peers: number
  bytes: number
}

/** How a download is going, and -- when it is going badly -- WHY.
 *
 *  `peersConnected` is wires; `peersDiscovered` is peers the swarm told us
 *  about, connected or not. The gap between them is the whole point: a stale
 *  announcement from behind NAT looks identical to an empty swarm unless you
 *  report both. */
export interface DownloadStatus {
  id: string
  magnet: string
  infoHash: string
  name: string
  state: 'starting' | 'finding-peers' | 'peers-unreachable' | 'downloading' | 'stalled' | 'verifying' | 'admitting' | 'failed'
  bytes: number
  downloaded: number
  progress: number
  downloadSpeed: number
  peersConnected: number
  peersDiscovered: number
  /** Discovery sources that have reported finding nothing, e.g. ['dht','lsd']. */
  silentSources: string[]
  error: string | null
  startedAt: number
}

interface Download {
  id: string
  magnet: string
  infoHash: string
  name: string
  dir: string
  torrent: WebTorrentDownload | null
  state: DownloadStatus['state']
  error: string | null
  startedAt: number
  lastBytes: number
  lastProgressAt: number
  silentSources: Set<string>
  settled: boolean
}

/** How long a download may sit connected-but-silent, or discovered-but-
 *  unconnected, before it says so. It keeps running either way -- reporting a
 *  stall is not the same as giving up on it, and that difference is what makes
 *  this a download manager rather than a fetch with extra words. */
const QUIET_MS = 15_000

const CLOSED = 'the app is closing'

/** A bundle served from a file instead of from memory. `path`'s last part must
 *  be the name the torrent is given: that is where the library looks for it.
 *  `saved` is the .torrent from an earlier start, which spares hashing it again. */
export interface SeedFile {
  path: string
  size: number
  saved?: Uint8Array | null
}

export class TorrentService {
  private client: WebTorrentClient | null = null
  private clientFailed: string | null = null
  /** Set by destroy(): nothing starts after it. */
  private closed = false
  /** How many callers are waiting for the torrent library to load. */
  private loading = 0
  /** Set while destroy() waits for the client to let go. */
  private destroying = false

  /** Where this service stands, in counts: for the record a quit leaves of
   *  what was still going (DIAGNOSTIC; nothing here names a letter). */
  snapshot(): Record<string, unknown> {
    return {
      client: this.client !== null,
      loading: this.loading,
      closed: this.closed,
      destroying: this.destroying,
      seeds: this.torrents.size,
      downloads: this.downloads.size,
      downloadStates: [...this.downloads.values()].map((d) => d.state)
    }
  }
  private readonly torrents = new Map<string, WebTorrentSeed>()
  private readonly magnets = new Map<string, string>()
  private readonly downloads = new Map<string, Download>()
  /** Where partial downloads live. Set per profile rather than webtorrent's
   *  default of /tmp/webtorrent, which is cleared on reboot (so nothing could
   *  resume) and SHARED BETWEEN PROFILES -- that sharing is what produced the
   *  misleading "verifying existing torrent data" when two instances were being
   *  debugged against each other. */
  private downloadRoot = ''

  setDownloadRoot(dir: string): void {
    this.downloadRoot = dir
  }

  /** One client, made on first use. A shell that never seeds never loads
   *  webtorrent at all, which is why this is not created in the constructor. */
  private async ensureClient(): Promise<WebTorrentClient> {
    if (this.client) return this.client
    if (this.clientFailed !== null) throw new Error(this.clientFailed)
    if (this.closed) throw new Error(CLOSED)
    this.loading++
    let WebTorrent: Awaited<ReturnType<typeof loadWebTorrent>>
    try {
      WebTorrent = await loadWebTorrent()
    } finally {
      this.loading--
    }
    // destroy() may have run while the library loaded. A client made now
    // would open its sockets in a process that is quitting, with nothing left
    // to close them: that has kept the app from exiting.
    if (this.closed) throw new Error(CLOSED)
    const c = new WebTorrent(torrentDiscoveryOptions())
    // A client-level error must not take the shell down with it.
    c.on('error', () => {
      /* per-torrent failures surface through status(); nothing to do here */
    })
    this.client = c
    return c
  }

  isSeeding(envelopeHash: string): boolean {
    return this.torrents.has(envelopeHash)
  }

  magnetFor(envelopeHash: string): string | null {
    return this.magnets.get(envelopeHash) ?? null
  }

  /** Start serving `tar` under `envelopeHash`. Idempotent: seeding something
   *  already seeded returns the existing magnet rather than a second torrent
   *  for the same bytes.
   *
   *  `trackers` are the ones the magnet it arrived by named (see trackersOf).
   *  Given any, the seed announces to THOSE instead of webtorrent's default
   *  public list: the publisher's trackers are where everyone following that
   *  magnet is looking, and the infohash is the same either way -- trackers
   *  sit outside the info dictionary -- so this joins the publisher's swarm
   *  rather than starting a parallel one nobody holding the magnet can see. */
  async start(
    envelopeHash: string,
    tar: Uint8Array | SeedFile,
    name: string,
    trackers: string[] = [],
    /** `atReady`: answer as soon as the torrent is built, without the moment
     *  allowed for its bytes to load. For picking shares back up at startup,
     *  where nobody is waiting to hand the magnet to someone: taken one after
     *  another, that moment was three seconds for every letter shared. */
    how: { atReady?: boolean } = {}
  ): Promise<{ magnet: string; torrentFile?: Uint8Array } | { error: string }> {
    const already = this.magnets.get(envelopeHash)
    if (already) return { magnet: already }
    let client: WebTorrentClient
    try {
      client = await this.ensureClient()
    } catch (e) {
      // Remembered, so every later attempt fails fast with the same reason
      // instead of re-running a dynamic import that will not succeed.
      this.clientFailed = (e as Error).message
      return { error: this.clientFailed }
    }
    const fromFile = tar instanceof Uint8Array ? null : tar
    return new Promise<{ magnet: string; torrentFile?: Uint8Array } | { error: string }>((resolve) => {
      let settled = false
      let torrent: WebTorrentSeed | undefined
      const accept = (t: WebTorrentSeed): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(grace)
        this.torrents.set(envelopeHash, t)
        this.magnets.set(envelopeHash, t.magnetURI)
        resolve({ magnet: t.magnetURI, ...(fromFile && t.torrentFile ? { torrentFile: t.torrentFile } : {}) })
      }
      const fail = (error: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(grace)
        // Whatever webtorrent got as far as building must go too. Left in the
        // client it would carry on announcing a thing the shell says it is
        // not serving, with no row anywhere to stop it from.
        try {
          torrent?.destroy()
        } catch {
          /* already gone */
        }
        resolve({ error })
      }
      // webtorrent's own callback waits for the first DHT announce as well as
      // the build, and with downloads running that has taken over 30 s. A seed
      // is serving once it is built and its bytes are loaded; the announce
      // carries on regardless. So: built ('ready'), a moment for the load,
      // then it counts as started.
      let grace: ReturnType<typeof setTimeout> | undefined
      // A file is hashed where it lies, all of it, before there is a torrent:
      // allowed 30 s and a second for every 10 MB (a quarter of an hour at 10 GB).
      const timer = setTimeout(() => {
        if (torrent?.infoHash && torrent.magnetURI) accept(torrent)
        else fail('seeding did not start (timed out building the torrent)')
      }, 30_000 + (fromFile && !fromFile.saved ? Math.ceil(fromFile.size / 10_000_000) * 1000 : 0))
      timer.unref?.()
      try {
        const opts = trackers.length ? { name, announce: trackers } : { name }
        if (fromFile?.saved) {
          // Served before: the torrent that was built then says what the pieces
          // are, and the file has not changed (its name is its hash).
          torrent = client.add(fromFile.saved, { path: dirname(fromFile.path), skipVerify: true, ...(trackers.length ? { announce: trackers } : {}) }, (t) => accept(t))
        } else {
          torrent = client.seed(fromFile ? fromFile.path : (tar as Uint8Array), opts, (t) => accept(t))
        }
        torrent.on('ready', () => {
          if (how.atReady && torrent?.magnetURI) return accept(torrent)
          grace = setTimeout(() => {
            if (torrent?.magnetURI) accept(torrent)
          }, 3_000)
          grace.unref?.()
        })
        torrent.on('error', (e) => fail(`seeding failed: ${String((e as Error)?.message ?? e)}`))
      } catch (e) {
        fail(`seeding failed: ${(e as Error).message}`)
      }
    })
  }

  /** Stop serving it. The bytes stay in the library; only the announcing stops. */
  stop(envelopeHash: string): boolean {
    const t = this.torrents.get(envelopeHash)
    this.torrents.delete(envelopeHash)
    this.magnets.delete(envelopeHash)
    if (!t) return false
    try {
      t.destroy()
    } catch {
      /* already gone */
    }
    return true
  }

  /** What is being announced right now, with live peer counts. */
  status(): SeedStatus[] {
    const out: SeedStatus[] = []
    for (const [envelopeHash, t] of this.torrents) {
      out.push({
        envelopeHash,
        magnet: this.magnets.get(envelopeHash) ?? t.magnetURI,
        // A torrent that has gone away still reports through the map until it
        // is stopped; treat unreadable counts as zero rather than throwing.
        peers: typeof t.numPeers === 'number' ? t.numPeers : 0,
        bytes: typeof t.length === 'number' ? t.length : 0
      })
    }
    return out
  }

  // ── Downloads ──────────────────────────────────────────────────────────────

  /** Begin (or resume) a download. Returns as soon as it is registered: the
   *  caller gets an id, not bytes. Progress is read through status(). */
  async startDownload(id: string, magnet: string, name: string): Promise<{ error: string } | null> {
    if (this.downloads.has(id)) return null
    const infoHash = infoHashOf(magnet)
    const dir = join(this.downloadRoot || '.', infoHash || id)
    const d: Download = {
      id,
      magnet,
      infoHash,
      name,
      dir,
      torrent: null,
      state: 'starting',
      error: null,
      startedAt: Date.now(),
      lastBytes: 0,
      lastProgressAt: Date.now(),
      silentSources: new Set(),
      settled: false
    }
    this.downloads.set(id, d)

    let client: WebTorrentClient
    try {
      client = await this.ensureClient()
    } catch (e) {
      this.clientFailed = (e as Error).message
      d.state = 'failed'
      d.error = this.clientFailed
      return { error: this.clientFailed }
    }
    try {
      mkdirSync(dir, { recursive: true })
      // Adding an infoHash we already hold partial data for makes webtorrent
      // re-verify what is on disk -- which is exactly what resuming is.
      const torrent = client.add(magnet, { path: dir }, () => {
        /* ready; state is derived in status() */
      })
      d.torrent = torrent
      d.state = 'finding-peers'
      torrent.on('noPeers', (source) => {
        if (typeof source === 'string') d.silentSources.add(source)
      })
      torrent.on('error', (err) => {
        d.state = 'failed'
        d.error = String((err as Error)?.message ?? err)
      })
      torrent.on('metadata', () => {
        if (!d.name && typeof torrent.name === 'string') d.name = torrent.name
      })
    } catch (e) {
      d.state = 'failed'
      d.error = (e as Error).message
      return { error: d.error }
    }
    return null
  }

  /** The torrent behind a download, for the caller that needs its bytes. */
  torrentFor(id: string): WebTorrentDownload | null {
    return this.downloads.get(id)?.torrent ?? null
  }

  /** The port peers reach this client on, or 0 before there is one. */
  port(): number {
    return typeof this.client?.torrentPort === 'number' ? this.client.torrentPort : 0
  }

  /** Point a download at a peer by address. Discovery is how peers are
   *  normally found; this is for a peer already known (and for tests, which
   *  run with discovery off). */
  addPeer(id: string, addr: string): boolean {
    const t = this.downloads.get(id)?.torrent
    try {
      return t?.addPeer ? t.addPeer(addr) : false
    } catch {
      return false
    }
  }

  /** Where a finished download's one file is on disk, or null. */
  downloadedFile(id: string): string | null {
    const d = this.downloads.get(id)
    const file = (d?.torrent as unknown as { files?: { path?: string }[] } | undefined)?.files?.[0]
    return d && file && typeof file.path === 'string' ? join(d.dir, file.path) : null
  }

  /** Have a finished download's torrent let go of its file, leaving the file
   *  where it is: so that it can be moved, which Windows refuses while it is
   *  open. The download stays listed; `finishDownload` clears up after it. */
  async releaseDownload(id: string): Promise<void> {
    const d = this.downloads.get(id)
    if (!d?.torrent) return
    const torrent = d.torrent as unknown as { destroy(cb: () => void): void }
    d.torrent = null
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5_000)
      try {
        torrent.destroy(() => {
          clearTimeout(t)
          resolve()
        })
      } catch {
        clearTimeout(t)
        resolve()
      }
    })
  }

  /** Mark where a download has got to, for states this service cannot see --
   *  reading the file out, and admission. */
  setDownloadState(id: string, state: DownloadStatus['state'], error?: string): void {
    const d = this.downloads.get(id)
    if (!d) return
    d.state = state
    if (error !== undefined) d.error = error
    if (state === 'verifying' || state === 'admitting') d.settled = true
  }

  /** Stop a download and remove its partial data. */
  cancelDownload(id: string): boolean {
    const d = this.downloads.get(id)
    if (!d) return false
    this.downloads.delete(id)
    // The partial file is worth nothing once the intent is gone, and left alone
    // it would accumulate silently.
    this.discard(d)
    return true
  }

  downloadStatus(): DownloadStatus[] {
    const now = Date.now()
    const out: DownloadStatus[] = []
    for (const d of this.downloads.values()) {
      const t = d.torrent
      const connected = num(t?.numPeers)
      // Internal API, read defensively: if a future webtorrent drops it we
      // report connected-only rather than inventing a number.
      const discovered = Math.max(connected, num(t?._peersLength))
      const downloaded = num(t?.downloaded)
      if (downloaded > d.lastBytes) {
        d.lastBytes = downloaded
        d.lastProgressAt = now
      }
      const quiet = now - d.lastProgressAt > QUIET_MS
      let state = d.state
      // Only diagnose while the transfer is still the swarm's business; once we
      // are verifying or admitting, peer counts say nothing useful.
      if (!d.settled && state !== 'failed') {
        if (downloaded > 0 && !quiet) state = 'downloading'
        else if (connected > 0 && quiet) state = 'stalled'
        else if (connected > 0) state = 'downloading'
        else if (discovered > 0 && quiet) state = 'peers-unreachable'
        else state = 'finding-peers'
      }
      out.push({
        id: d.id,
        magnet: d.magnet,
        infoHash: d.infoHash,
        name: d.name || t?.name || '',
        state,
        bytes: num(t?.length),
        downloaded,
        progress: t && typeof t.progress === 'number' ? t.progress : 0,
        downloadSpeed: num(t?.downloadSpeed),
        peersConnected: connected,
        peersDiscovered: discovered,
        silentSources: [...d.silentSources],
        error: d.error,
        startedAt: d.startedAt
      })
    }
    return out
  }

  /** Drop a finished download's bookkeeping and its now-redundant partial file.
   *  The bytes live in the library's CAS and the seed store by this point. */
  finishDownload(id: string): void {
    const d = this.downloads.get(id)
    if (!d) return
    this.downloads.delete(id)
    this.discard(d)
  }

  /** Stop a download's torrent and remove its folder, in that order. Removing
   *  the folder while the torrent still had the file open is what Windows
   *  refuses: the file went and the folder stayed, one empty folder for every
   *  letter ever fetched. So the folder goes once the torrent has let go, and
   *  again a moment later in case it never says so. */
  private discard(d: Download): void {
    const remove = (): void => void rm(d.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => undefined)
    try {
      if (d.torrent) (d.torrent as unknown as { destroy(cb: () => void): void }).destroy(remove)
      else remove()
    } catch {
      remove()
    }
    setTimeout(remove, 5_000).unref()
  }

  /**
   * Remove the empty folders that finished downloads left behind (see
   * discard). `keep` names the folders of downloads still wanted. Only EMPTY
   * folders go: one with data in it is somebody's partial download, wanted or
   * not, and is not this sweep's to judge. Returns how many went.
   */
  async sweepDownloadRoot(keep: Set<string>): Promise<number> {
    if (!this.downloadRoot) return 0
    let gone = 0
    let names: string[]
    try {
      names = await readdir(this.downloadRoot)
    } catch {
      return 0 // no downloads folder yet
    }
    for (const name of names) {
      if (keep.has(name)) continue
      try {
        await rmdir(join(this.downloadRoot, name)) // fails on anything but an empty folder
        gone++
      } catch {
        /* not empty, not a folder, or in use: left alone */
      }
    }
    return gone
  }

  async destroy(): Promise<void> {
    this.closed = true
    for (const id of [...this.downloads.keys()]) {
      // Leave the partial data: the transfers table still records the intent,
      // so a restart resumes rather than starts over.
      const d = this.downloads.get(id)
      this.downloads.delete(id)
      try {
        d?.torrent?.destroy()
      } catch {
        /* already gone */
      }
    }
    for (const hash of [...this.torrents.keys()]) this.stop(hash)
    const c = this.client
    this.client = null
    if (!c) return
    this.destroying = true
    await new Promise<void>((resolve) => {
      try {
        c.destroy(() => resolve())
      } catch {
        resolve()
      }
    })
    this.destroying = false
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** The infohash out of a magnet, lowercased, or '' if it names none. */
export function infoHashOf(magnet: string): string {
  const m = /xt=urn:btih:([0-9a-z]+)/i.exec(magnet)
  return m ? m[1]!.toLowerCase() : ''
}

/** At most this many trackers are kept from a magnet, each at most this long.
 *  Together they keep a re-posted magnet well inside the relay's 2048-char tag
 *  cap, and stop one magnet from making the seeder announce to a hundred hosts. */
const MAX_TRACKERS = 8
const MAX_TRACKER_LEN = 128

/** The `tr=` trackers a magnet names that a seed can announce to: the schemes
 *  webtorrent speaks, deduplicated, in the magnet's order, bounded.
 *
 *  These are the publisher's choice, like everything else in a magnet. Using
 *  them tells those hosts this machine is serving the thing -- which the
 *  download already told them, since a download announces to the same list. */
export function trackersOf(magnet: string): string[] {
  const q = magnet.indexOf('?')
  if (!/^magnet:/i.test(magnet) || q < 0) return []
  const out: string[] = []
  for (const part of magnet.slice(q + 1).split('&')) {
    const eq = part.indexOf('=')
    if (eq < 0 || part.slice(0, eq).toLowerCase() !== 'tr') continue
    let url: string
    try {
      url = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')).trim()
    } catch {
      continue
    }
    if (url.length > MAX_TRACKER_LEN || !/^(?:udp|https?|wss?):\/\/[^\s/]/i.test(url)) continue
    if (!out.includes(url)) out.push(url)
    if (out.length === MAX_TRACKERS) break
  }
  return out
}

/** The `dn=` display name a magnet carries, if any. It is the publisher's
 *  claim, like every other name in this system, and is shown as such. */
export function displayNameOf(magnet: string): string {
  const m = /[?&]dn=([^&]+)/i.exec(magnet)
  if (!m) return ''
  try {
    return decodeURIComponent(m[1]!.replace(/\+/g, ' ')).slice(0, 120)
  } catch {
    return ''
  }
}
