import { lookup } from 'node:dns/promises'
import { connect as tcpConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { parseThingEvent, summarizeThingEvent, buildDeletionEvent, buildThingEvent, buildAnonymousThingEvent, THING_KIND, DELETION_KIND, MAX_INLINE_BUNDLE, MAX_INLINE_PROOF_BUNDLE, inlineCap, TAG, type NostrEvent, type ParsedThingEvent, type ThingEventSummary } from './event.js'

// ── Relays ───────────────────────────────────────────────────────────────────
// One long-lived connection per relay, subscriptions on top — the shape the
// torrent service already uses, for the same reason: the useful thing is a
// stream that stays open, not a request that resolves.
//
// A relay is a STRANGER. It can send anything, at any rate, forever. So every
// arrival is parsed defensively, bounded, and handed to admission, which is the
// only thing here that decides whether a thing is real.

export { buildThingEvent, buildAnonymousThingEvent, buildDeletionEvent, summarizeThingEvent, DELETION_KIND, parseThingEvent, THING_KIND, MAX_INLINE_BUNDLE, MAX_INLINE_PROOF_BUNDLE, inlineCap, TAG }
export type { NostrEvent, ParsedThingEvent, ThingEventSummary }

export interface RelayStatus {
  url: string
  state: 'connecting' | 'open' | 'closed' | 'failed'
  error: string | null
  /** Events accepted since this connection opened, and events refused. */
  received: number
  refused: number
}

/** What one relay said about one event we sent it.
 *
 *  `accepted` and `refused` are the relay's own answer (NIP-01 `OK`). The
 *  other two are ours: `no-answer` means the event was sent and the relay said
 *  nothing in time, which is NOT acceptance; `not-connected` means it was
 *  never sent. `message` is the relay's text, bounded and stripped of control
 *  characters -- a stranger wrote it. */
export interface RelayReply {
  url: string
  outcome: 'accepted' | 'refused' | 'no-answer' | 'not-connected'
  message: string
}

/** What one relay listed when asked. */
export interface RelayListing {
  url: string
  events: ThingEventSummary[]
  /** Why the list may be short or empty, in the relay's words or ours. */
  error: string | null
}

/** How long a relay gets to answer before we stop waiting. */
export const REPLY_TIMEOUT_MS = 6_000
/** The most events one listing takes from one relay. */
export const MAX_LISTED = 500

const relayText = (v: unknown): string =>
  (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 200)

export interface Subscription {
  id: string
  /** Tag filters, e.g. { 'thing-group': [path] }. Empty means all things. */
  tags: Record<string, string[]>
  since: number
}

/** What a relay hands us, once it has survived parsing. The caller decides what
 *  to do with it -- this layer never touches the library. */
export type OnThing = (ev: ParsedThingEvent, relayUrl: string) => void

/** How many events one relay may have handled per window before we stop
 *  reading it. A relay that floods is not malfunctioning, it is hostile, and
 *  the cost of ignoring it must be bounded rather than unbounded. */
const MAX_EVENTS_PER_WINDOW = 500
const WINDOW_MS = 10_000

interface Conn {
  url: string
  ws: WebSocket | null
  state: RelayStatus['state']
  error: string | null
  received: number
  refused: number
  windowStart: number
  windowCount: number
  /** Subscriptions to (re)send whenever this connection opens. */
  subs: Map<string, Subscription>
  closedByUs: boolean
  /** Whether this run of failures has been looked into (see whyNot). */
  diagnosed: boolean
  retry: ReturnType<typeof setTimeout> | null
  /** Events sent and not yet answered, by event id. */
  awaiting: Map<string, (ok: boolean, message: string) => void>
  /** One-off listings in flight, by subscription id. */
  listings: Map<string, { events: ThingEventSummary[]; done: (error: string | null) => void }>
}

/** Why a relay address will not connect, in words.
 *
 *  A WebSocket that fails says only that it failed. So, once per run of
 *  failures, the same address is tried by hand: is there such a name, does
 *  anything answer there, does it answer securely. This reaches nowhere the
 *  connection attempt itself did not just reach. */
export async function whyNot(url: string, timeoutMs = 5_000): Promise<string> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'That is not an address.'
  }
  const secure = u.protocol === 'wss:'
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = Number(u.port) || (secure ? 443 : 80)
  try {
    await lookup(host)
  } catch {
    return `There is no such name as ${host}. Check the address for a typing mistake.`
  }
  return new Promise((resolve) => {
    const socket = secure ? tlsConnect({ host, port, servername: host }) : tcpConnect({ host, port })
    const done = (words: string): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve(words)
    }
    const timer = setTimeout(() => done(`${host} did not answer within ${Math.round(timeoutMs / 1000)} seconds. It may be down, or something between you and it is blocking the connection.`), timeoutMs)
    timer.unref?.()
    socket.once(secure ? 'secureConnect' : 'connect', () =>
      done(`Something answers at ${host}, but it did not accept a relay connection. It may not be a relay, or the path after the name may be wrong.`)
    )
    socket.once('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? ''
      if (code === 'ECONNREFUSED') return done(`Nothing is listening at ${host} on port ${port}. The relay may be down.`)
      if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ECONNRESET')
        return done(`${host} could not be reached. It may be down, or you may be offline.`)
      if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code)) return done(`${host} answered, but its security certificate was not accepted (${code}).`)
      if (/SSL|TLS|EPROTO/.test(code)) return done(`${host} answered, but not with a secure connection. Try ws:// only if you trust the network in between.`)
      done(`Could not connect to ${host}${code ? ` (${code})` : ''}.`)
    })
  })
}

export class NostrService {
  private readonly conns = new Map<string, Conn>()
  /** Subscriptions belong to the SERVICE, not to a connection: a relay added
   *  later must get the same interests, or "add a relay" would silently be a
   *  no-op until the next restart. */
  private readonly subs = new Map<string, Subscription>()
  private onThing: OnThing = () => undefined
  private maxBundleBytes = MAX_INLINE_BUNDLE

  setHandler(fn: OnThing): void {
    this.onThing = fn
  }

  setMaxBundleBytes(n: number): void {
    this.maxBundleBytes = n
  }

  status(): RelayStatus[] {
    return [...this.conns.values()].map((c) => ({
      url: c.url,
      state: c.state,
      error: c.error,
      received: c.received,
      refused: c.refused
    }))
  }

  /** Connect (or reuse a connection) to a relay. */
  connect(url: string): void {
    if (this.conns.has(url)) return
    const conn: Conn = {
      url,
      ws: null,
      state: 'connecting',
      error: null,
      received: 0,
      refused: 0,
      windowStart: Date.now(),
      windowCount: 0,
      subs: new Map(this.subs),
      closedByUs: false,
      diagnosed: false,
      retry: null,
      awaiting: new Map(),
      listings: new Map()
    }
    this.conns.set(url, conn)
    this.open(conn)
  }

  disconnect(url: string): boolean {
    const c = this.conns.get(url)
    if (!c) return false
    c.closedByUs = true
    if (c.retry) clearTimeout(c.retry)
    try {
      c.ws?.close()
    } catch {
      /* already gone */
    }
    this.conns.delete(url)
    return true
  }

  /** Ask every connected relay for things matching this subscription. */
  subscribe(sub: Subscription): void {
    this.subs.set(sub.id, sub)
    for (const c of this.conns.values()) {
      c.subs.set(sub.id, sub)
      if (c.state === 'open') this.sendReq(c, sub)
    }
  }

  unsubscribe(id: string): void {
    this.subs.delete(id)
    for (const c of this.conns.values()) {
      if (!c.subs.delete(id)) continue
      try {
        c.ws?.send(JSON.stringify(['CLOSE', id]))
      } catch {
        /* the connection will be rebuilt without it */
      }
    }
  }

  /** Publish an event to every connected relay. Returns how many took it. */
  publish(event: NostrEvent): number {
    let sent = 0
    for (const c of this.conns.values()) {
      if (c.state !== 'open' || !c.ws) continue
      try {
        c.ws.send(JSON.stringify(['EVENT', event]))
        sent++
      } catch {
        /* a relay that will not take it is not an error worth failing on */
      }
    }
    return sent
  }

  /** Send an event and wait for what each relay says about it.
   *
   *  A relay that is not connected is reported, not skipped, so the caller can
   *  show every relay on the list. `only` narrows it to one relay. */
  async publishAndWait(event: NostrEvent, only?: string, timeoutMs = REPLY_TIMEOUT_MS): Promise<RelayReply[]> {
    const frame = JSON.stringify(['EVENT', event])
    const conns = [...this.conns.values()].filter((c) => only === undefined || c.url === only)
    return Promise.all(
      conns.map(
        (c) =>
          new Promise<RelayReply>((resolve) => {
            if (c.state !== 'open' || !c.ws) return resolve({ url: c.url, outcome: 'not-connected', message: '' })
            const finish = (r: Omit<RelayReply, 'url'>): void => {
              clearTimeout(timer)
              c.awaiting.delete(event.id)
              resolve({ url: c.url, ...r })
            }
            const timer = setTimeout(() => finish({ outcome: 'no-answer', message: '' }), timeoutMs)
            c.awaiting.set(event.id, (ok, message) => finish({ outcome: ok ? 'accepted' : 'refused', message }))
            try {
              c.ws.send(frame)
            } catch (e) {
              finish({ outcome: 'not-connected', message: relayText((e as Error).message) })
            }
          })
      )
    )
  }

  /** Ask each connected relay for the letter events one key posted there.
   *
   *  What comes back is what the relay CHOSE to list: every event is checked
   *  to be really signed by that key, but a relay can leave things out. */
  async listBy(pubkey: string, timeoutMs = REPLY_TIMEOUT_MS): Promise<RelayListing[]> {
    return Promise.all(
      [...this.conns.values()].map(
        (c) =>
          new Promise<RelayListing>((resolve) => {
            if (c.state !== 'open' || !c.ws) return resolve({ url: c.url, events: [], error: 'not connected' })
            const subId = `mine-${Math.random().toString(36).slice(2, 10)}`
            const entry = {
              events: [] as ThingEventSummary[],
              done: (error: string | null): void => {
                clearTimeout(timer)
                c.listings.delete(subId)
                try {
                  c.ws?.send(JSON.stringify(['CLOSE', subId]))
                } catch {
                  /* gone already */
                }
                resolve({ url: c.url, events: entry.events.filter((e) => e.pubkey === pubkey), error })
              }
            }
            const timer = setTimeout(() => entry.done('the relay did not finish answering'), timeoutMs)
            c.listings.set(subId, entry)
            try {
              c.ws.send(JSON.stringify(['REQ', subId, { kinds: [THING_KIND], authors: [pubkey], limit: MAX_LISTED }]))
            } catch {
              entry.done('not connected')
            }
          })
      )
    )
  }

  destroy(): void {
    for (const url of [...this.conns.keys()]) this.disconnect(url)
  }

  private sendReq(c: Conn, sub: Subscription): void {
    const filter: Record<string, unknown> = { kinds: [THING_KIND], since: sub.since }
    for (const [tag, values] of Object.entries(sub.tags)) filter[`#${tag}`] = values
    try {
      c.ws?.send(JSON.stringify(['REQ', sub.id, filter]))
    } catch {
      /* resent when the connection reopens */
    }
  }

  private open(c: Conn): void {
    let ws: WebSocket
    try {
      ws = new WebSocket(c.url)
    } catch (e) {
      c.state = 'failed'
      c.error = (e as Error).message
      return
    }
    c.ws = ws
    c.state = 'connecting'

    ws.addEventListener('open', () => {
      c.state = 'open'
      c.error = null
      c.diagnosed = false
      // Re-send every subscription: a reconnect must resume, not forget.
      for (const sub of c.subs.values()) this.sendReq(c, sub)
    })
    ws.addEventListener('error', () => {
      // The event carries nothing useful, so the reason is looked for once
      // per run of failures and kept until the relay connects again.
      if (c.state === 'open') {
        c.error = 'The connection was lost.'
        return
      }
      if (c.diagnosed) return
      c.diagnosed = true
      c.error = 'Could not connect.'
      void whyNot(c.url)
        .then((words) => {
          if (c.state !== 'open' && this.conns.get(c.url) === c) c.error = words
        })
        .catch(() => undefined)
    })
    ws.addEventListener('close', () => {
      if (c.state === 'open' && !c.closedByUs && !c.error) c.error = 'The relay closed the connection.'
      c.state = 'closed'
      c.ws = null
      // Whatever was waiting on this connection will not be answered now.
      for (const answer of [...c.awaiting.values()]) answer(false, 'the connection closed before the relay answered')
      for (const l of [...c.listings.values()]) l.done('the connection closed')
      if (c.closedByUs) return
      // Reconnect, unhurriedly. A relay that is down should cost us a socket
      // every so often, not a tight loop.
      c.retry = setTimeout(() => this.conns.has(c.url) && this.open(c), 5_000)
      c.retry.unref?.()
    })
    ws.addEventListener('message', (msg: MessageEvent) => this.onMessage(c, msg))
  }

  private onMessage(c: Conn, msg: MessageEvent): void {
    // Rate window: a flooding relay stops being read rather than being allowed
    // to spend this process's time without limit.
    const now = Date.now()
    if (now - c.windowStart > WINDOW_MS) {
      c.windowStart = now
      c.windowCount = 0
    }
    if (++c.windowCount > MAX_EVENTS_PER_WINDOW) return

    let frame: unknown
    try {
      frame = JSON.parse(typeof msg.data === 'string' ? msg.data : '')
    } catch {
      c.refused++
      return
    }
    if (!Array.isArray(frame)) return
    // ["OK", eventId, accepted, message]: the relay's answer to an event we sent.
    if (frame[0] === 'OK') {
      if (typeof frame[1] === 'string') c.awaiting.get(frame[1])?.(frame[2] === true, relayText(frame[3]))
      return
    }
    // ["NOTICE", message] names no event. A relay that cannot even read what
    // we sent (too large for it, say) answers this way, so while something is
    // waiting for an answer the notice is taken to be about it. With nothing
    // waiting, a notice is only talk.
    if (frame[0] === 'NOTICE') {
      for (const answer of [...c.awaiting.values()]) answer(false, relayText(frame[1]))
      return
    }
    // A one-off listing: its events are described, never admitted.
    const listing = typeof frame[1] === 'string' ? c.listings.get(frame[1]) : undefined
    if (listing) {
      if (frame[0] === 'EVENT') {
        const summary = summarizeThingEvent(frame[2])
        if (summary && listing.events.length < MAX_LISTED) listing.events.push(summary)
      } else if (frame[0] === 'EOSE') listing.done(null)
      else if (frame[0] === 'CLOSED') listing.done(relayText(frame[2]) || 'the relay closed the request')
      return
    }
    // NIP-01: ["EVENT", subId, event]. EOSE carries nothing we need.
    if (frame[0] !== 'EVENT') return

    const parsed = parseThingEvent(frame[2], this.maxBundleBytes)
    if ('error' in parsed) {
      c.refused++
      return
    }
    c.received++
    this.onThing(parsed, c.url)
  }
}
