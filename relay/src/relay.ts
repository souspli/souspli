// The relay itself: one Durable Object holding every socket and every event.
//
// Sockets use the hibernation API, so the object is evicted from memory between
// messages and costs nothing while people are merely connected. That means NO
// state may live in a field: a subscription is kept in the socket's own
// attachment, and everything else is in the object's SQLite storage.
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './index'
import { ADMIN_METHODS, adminAuthError, contentBytes, deletionTargets, DELETION_KIND, firstTag, keySet, matches, parseAdmin, parseFilter, policyError, rateLimited, shapeError, verifyEvent, type Filter, type NostrEvent, type Policy } from './nostr'

const MAX_SUBS = 4
const MAX_FILTERS = 4
const MAX_FILTER_JSON = 400 // a socket attachment holds 2 KB in all
// What one EVENT frame may hold besides its content: 16 tags of up to 2 KB,
// and the id, key, signature and JSON around them.
const FRAME_OVERHEAD_BYTES = 40 * 1024
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 1000
const MAX_SCAN = 20_000
const MAX_ADMIN_BODY = 1000

interface Attachment {
  /** Hash of the address, for rate limiting only. Never stored with an event. */
  who: string
  subs: Record<string, Filter[]>
}

const hourNow = (): number => Math.floor(Date.now() / 3_600_000)

async function digest(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(d.subarray(0, 12), (x) => x.toString(16).padStart(2, '0')).join('')
}

export class Relay extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id         TEXT PRIMARY KEY,
        pubkey     TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        raw        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_time ON events (created_at);
      -- Posts per key (a pubkey, or a hashed address) per hour. Rows older than
      -- the previous hour are deleted as new ones are written.
      CREATE TABLE IF NOT EXISTS rate (
        key  TEXT NOT NULL,
        hour INTEGER NOT NULL,
        n    INTEGER NOT NULL,
        PRIMARY KEY (key, hour)
      );
      -- What the operator has refused (README: The operator's commands): keys
      -- that may not post, and letters, by the hash in an event's x tag, that
      -- are not taken again from anybody.
      CREATE TABLE IF NOT EXISTS refused_keys (pubkey TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refused_letters (x TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `)
  }

  private policy(): Policy {
    return {
      ...contentBytes(this.env),
      // The deployment's list, and the operator's.
      blockedPubkeys: new Set([...keySet(this.env.BLOCKED_PUBKEYS), ...this.column('SELECT pubkey AS v FROM refused_keys ORDER BY at')]),
      trustedPubkeys: keySet(this.env.TRUSTED_PUBKEYS),
      maxFutureSeconds: 3600
    }
  }

  private column(query: string): string[] {
    return this.ctx.storage.sql.exec(query).toArray().map((r) => r.v as string)
  }

  // ── The operator's commands ────────────────────────────────────────────────
  //
  // A signed copy of a letter stays valid for ever, so taking one down has to
  // be remembered: otherwise anybody holding it could post it again.
  private async admin(request: Request): Promise<Response> {
    const answer = (body: Record<string, unknown>, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/nostr+json+rpc' } })
    const body = new Uint8Array(await request.arrayBuffer())
    if (body.length > MAX_ADMIN_BODY) return answer({ error: 'request too large' }, 413)
    const denied = adminAuthError(request.headers.get('Authorization'), request.url, body, keySet(this.env.ADMIN_PUBKEYS), Math.floor(Date.now() / 1000))
    if (denied) return answer({ error: denied }, 401)
    const ask = parseAdmin(new TextDecoder().decode(body))
    if (typeof ask === 'string') return answer({ error: ask }, 400)
    const sql = this.ctx.storage.sql
    const now = Math.floor(Date.now() / 1000)
    const { method, target } = ask
    if (method === 'supportedmethods') return answer({ result: ADMIN_METHODS })
    if (method === 'listbannedpubkeys') return answer({ result: this.column('SELECT pubkey AS v FROM refused_keys ORDER BY at').map((pubkey) => ({ pubkey })) })
    if (method === 'listbannedletters') return answer({ result: this.column('SELECT x AS v FROM refused_letters ORDER BY at').map((x) => ({ x })) })
    let removed = 0
    if (method === 'banpubkey') {
      sql.exec('INSERT OR IGNORE INTO refused_keys (pubkey, at) VALUES (?,?)', target, now)
      removed = sql.exec('DELETE FROM events WHERE pubkey = ?', target).rowsWritten
    } else if (method === 'allowpubkey') {
      sql.exec('DELETE FROM refused_keys WHERE pubkey = ?', target)
    } else if (method === 'banletter') {
      sql.exec('INSERT OR IGNORE INTO refused_letters (x, at) VALUES (?,?)', target, now)
      // No index on the tag: the room is small, and this is rare.
      for (const row of sql.exec('SELECT id, raw FROM events').toArray()) {
        if (firstTag(JSON.parse(row.raw as string) as NostrEvent, 'x') === target) removed += sql.exec('DELETE FROM events WHERE id = ?', row.id).rowsWritten
      }
    } else {
      sql.exec('DELETE FROM refused_letters WHERE x = ?', target)
    }
    return answer({ result: true, removed })
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return this.admin(request)
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server)
    // The address is needed to stop one machine flooding the room, and for
    // nothing else. It is hashed with the hour, so what is kept cannot be
    // joined to anything after that hour, and it is never written next to an
    // event: the relay does not record who posted from where.
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    const att: Attachment = { who: await digest(`${ip}|${hourNow()}`), subs: {} }
    server.serializeAttachment(att)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Before any parsing: nothing longer than the largest event the policy
    // would accept. This has to follow the content limits -- a fixed bound
    // below the proof allowance turns every proof letter away here, with a
    // NOTICE the app does not show, before the allowance is ever consulted.
    const maxFrame = this.policy().maxProofContentBytes + FRAME_OVERHEAD_BYTES
    if (typeof message !== 'string' || message.length > maxFrame) return this.notice(ws, 'message too large or not text')
    let frame: unknown
    try {
      frame = JSON.parse(message)
    } catch {
      return this.notice(ws, 'not JSON')
    }
    if (!Array.isArray(frame) || typeof frame[0] !== 'string') return this.notice(ws, 'not a NIP-01 message')
    if (frame[0] === 'EVENT') return this.onEvent(ws, frame[1])
    if (frame[0] === 'REQ') return this.onReq(ws, frame[1], frame.slice(2))
    if (frame[0] === 'CLOSE') return this.onClose(ws, frame[1])
    this.notice(ws, `unsupported: ${frame[0].slice(0, 20)}`)
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye')
    } catch {
      /* already closed */
    }
  }

  /** The hourly limits for this event's key and the address it came from:
   *  whether either is used up, and how to count the event once it is taken. */
  private rate(ws: WebSocket, ev: NostrEvent): { over: string | null; count: () => void } {
    const sql = this.ctx.storage.sql
    const att = ws.deserializeAttachment() as Attachment
    const hour = hourNow()
    const over = (key: string, max: number): boolean => {
      const row = sql.exec('SELECT n FROM rate WHERE key = ? AND hour = ?', key, hour).toArray()[0] as { n: number } | undefined
      return (row?.n ?? 0) >= max
    }
    // A trusted key (the operator's own publishing bot) skips the limits and
    // is not counted, so a burst of its posts cannot use up the address's
    // allowance for anything else sent from the same machine.
    const limited = rateLimited(ev, this.policy())
    const count = (): void => {
      for (const key of limited ? [`k:${ev.pubkey}`, `a:${att.who}`] : []) {
        sql.exec('INSERT INTO rate (key, hour, n) VALUES (?,?,1) ON CONFLICT (key, hour) DO UPDATE SET n = n + 1', key, hour)
      }
      sql.exec('DELETE FROM rate WHERE hour < ?', hour - 1)
    }
    if (limited && over(`k:${ev.pubkey}`, Number(this.env.EVENTS_PER_PUBKEY_PER_HOUR) || 60)) return { over: 'rate-limited: too many posts from this key this hour', count }
    if (limited && over(`a:${att.who}`, Number(this.env.EVENTS_PER_IP_PER_HOUR) || 120)) return { over: 'rate-limited: too many posts from this address this hour', count }
    return { over: null, count }
  }

  // ── Deletion (NIP-09) ──────────────────────────────────────────────────────
  //
  // A key may take down what it posted. The relay acts on the request and
  // keeps nothing of it: it is not stored and not passed to subscribers. That
  // matches what this relay is -- a letter lives in its readers' libraries, and
  // a copy already delivered is theirs. Deleting here only stops the relay
  // handing the event to anyone who asks later.
  private onDeletion(ws: WebSocket, ev: NostrEvent): void {
    const refuse = (why: string): void => this.send(ws, ['OK', ev.id, false, why])
    const targets = deletionTargets(ev, this.policy(), Math.floor(Date.now() / 1000))
    if (typeof targets === 'string') return refuse(targets)
    // Counted like a post: each one costs a signature check.
    const rate = this.rate(ws, ev)
    if (rate.over) return refuse(rate.over)
    if (!verifyEvent(ev)) return refuse('invalid: id or signature does not verify')
    const sql = this.ctx.storage.sql
    let removed = 0
    // By id AND key: naming someone else's event deletes nothing.
    for (const id of targets) removed += sql.exec('DELETE FROM events WHERE id = ? AND pubkey = ?', id, ev.pubkey).rowsWritten
    rate.count()
    this.send(ws, ['OK', ev.id, true, `deleted: ${removed}`])
  }

  // ── EVENT ──────────────────────────────────────────────────────────────────

  private onEvent(ws: WebSocket, raw: unknown): void {
    const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id.slice(0, 64) : ''
    const refuse = (why: string): void => this.send(ws, ['OK', id, false, why])

    // Cheapest first: shape, then policy, then the rate limit, and only then
    // the hashing and the signature -- so junk costs as little as possible.
    const shape = shapeError(raw)
    if (shape) return refuse(shape)
    const ev = raw as NostrEvent
    if (ev.kind === DELETION_KIND) return this.onDeletion(ws, ev)
    const policy = policyError(ev, this.policy(), Math.floor(Date.now() / 1000))
    if (policy) return refuse(policy)

    const sql = this.ctx.storage.sql
    if (sql.exec('SELECT 1 FROM refused_letters WHERE x = ?', firstTag(ev, 'x')).toArray().length > 0) {
      return refuse('blocked: this letter was taken down by the relay')
    }
    if (sql.exec('SELECT 1 FROM events WHERE id = ?', ev.id).toArray().length > 0) {
      return this.send(ws, ['OK', ev.id, true, 'duplicate: already have this event'])
    }
    const rate = this.rate(ws, ev)
    if (rate.over) return refuse(rate.over)

    if (!verifyEvent(ev)) return refuse('invalid: id or signature does not verify')

    // Only the seven NIP-01 fields are kept -- anything else a client tacked on
    // is not covered by the signature and is not ours to pass along. (Field
    // order does not matter: the id is over a canonical array, not this JSON.)
    const clean: NostrEvent = { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig }
    sql.exec('INSERT OR IGNORE INTO events (id, pubkey, created_at, raw) VALUES (?,?,?,?)', ev.id, ev.pubkey, ev.created_at, JSON.stringify(clean))
    rate.count()
    // Retention: the newest MAX_EVENTS. A letter lives in its readers'
    // libraries; the relay is how it gets there, not where it is kept.
    const max = Number(this.env.MAX_EVENTS) || 50_000
    sql.exec(
      'DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY created_at DESC, id LIMIT -1 OFFSET ?)',
      max
    )

    this.send(ws, ['OK', ev.id, true, ''])
    for (const other of this.ctx.getWebSockets()) {
      const subs = (other.deserializeAttachment() as Attachment | null)?.subs ?? {}
      for (const [subId, filters] of Object.entries(subs)) {
        if (filters.some((f) => matches(clean, f))) this.send(other, ['EVENT', subId, clean])
      }
    }
  }

  // ── REQ / CLOSE ────────────────────────────────────────────────────────────

  private onReq(ws: WebSocket, subId: unknown, rawFilters: unknown[]): void {
    if (typeof subId !== 'string' || subId.length === 0 || subId.length > 64) return this.notice(ws, 'bad subscription id')
    const closed = (why: string): void => this.send(ws, ['CLOSED', subId, why])
    if (rawFilters.length === 0 || rawFilters.length > MAX_FILTERS) return closed(`error: between 1 and ${MAX_FILTERS} filters`)
    const filters: Filter[] = []
    for (const raw of rawFilters) {
      const f = parseFilter(raw)
      if (!f) return closed('error: a filter is not an object')
      if (JSON.stringify(f).length > MAX_FILTER_JSON) return closed('error: filter too large')
      filters.push(f)
    }
    const att = ws.deserializeAttachment() as Attachment
    if (!(subId in att.subs) && Object.keys(att.subs).length >= MAX_SUBS) return closed(`error: at most ${MAX_SUBS} subscriptions`)
    att.subs[subId] = filters
    ws.serializeAttachment(att)

    // Stored events: the newest `limit` that match, sent OLDEST FIRST. A reader
    // that follows a cursor moves it as it goes; newest-first would put the
    // cursor past everything older the moment the first event landed, and an
    // interrupted catch-up would then never see the rest.
    const limit = Math.min(Math.max(...filters.map((f) => f.limit ?? DEFAULT_LIMIT)), MAX_LIMIT)
    const since = Math.min(...filters.map((f) => f.since ?? 0))
    const out: NostrEvent[] = []
    let scanned = 0
    for (const row of this.ctx.storage.sql.exec('SELECT raw FROM events WHERE created_at >= ? ORDER BY created_at DESC, id', since)) {
      if (++scanned > MAX_SCAN || out.length >= limit) break
      const ev = JSON.parse(row.raw as string) as NostrEvent
      if (filters.some((f) => matches(ev, f))) out.push(ev)
    }
    for (const ev of out.reverse()) this.send(ws, ['EVENT', subId, ev])
    this.send(ws, ['EOSE', subId])
  }

  private onClose(ws: WebSocket, subId: unknown): void {
    if (typeof subId !== 'string') return
    const att = ws.deserializeAttachment() as Attachment
    delete att.subs[subId]
    ws.serializeAttachment(att)
  }

  private notice(ws: WebSocket, text: string): void {
    this.send(ws, ['NOTICE', text])
  }

  private send(ws: WebSocket, frame: unknown[]): void {
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      /* the socket went away; nothing to tell it */
    }
  }
}
