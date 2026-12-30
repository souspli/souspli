import { randomBytes } from 'node:crypto'
import https from 'node:https'
import { networkInterfaces } from 'node:os'
import { WebSocketServer, type WebSocket } from 'ws'
import { certFingerprint, type ApiCert } from './cert.js'
import { describeClearance, type Clearance } from './classification.js'
import type { ApiConfig, ApiKey, Permission } from './config.js'
import { verifySsh, parseSshKey } from './ssh.js'

// ── The API: a WebSocket inside TLS, signed into with an SSH key ─────────────
//
//   server → {"type":"hello","v":1,"nonce":"<64 hex>"}
//   client → {"type":"auth","key":"SHA256:…","timestamp":<unix ms>,"signature":"<base64>"}
//   server → {"type":"ready","name":"…","permissions":[…],"clearance":{…},"methods":[…]}
//   client → {"id":1,"method":"feed","params":[…]}
//   server → {"id":1,"result":…}   or   {"id":1,"error":{"code":"forbidden","message":"missing READ permission"}}
//   server → {"event":"feed-changed"}            (to keys with READ)
//
// The signature is ed25519, by the SSH key, over authMessage(): a fixed first
// line, the server's nonce, the fingerprint of the TLS certificate THE CLIENT
// SAW, and the time. The nonce is new for every connection, so a signature is
// good once. The certificate in it means a signature made to somebody sitting
// in the middle, who must show a certificate of their own, is no use to them
// here. The first line means it cannot be a signature over anything else.
//
// Signing in says who is there. What they may do is asked again at every
// call, from the settings as they are at that moment: a key removed on the
// API page is gone from its open connections too.

export const API_VERSION = 1
const AUTH_WINDOW_MS = 2 * 60_000
const AUTH_WITHIN_MS = 10_000
const MAX_MESSAGE = 48 * 1024 * 1024
const MAX_UNAUTHENTICATED = 4096
const MAX_CONNECTIONS = 16
const MAX_FAILURES = 5
const LOCKOUT_MS = 60_000
const REBIND_MS = 30_000
const ACTIVITY_KEPT = 100

/** The exact text a client signs to sign in. */
export function authMessage(nonce: string, certFingerprint256: string, timestamp: number): string {
  return `souspli-api-auth-v${API_VERSION}\n${nonce}\n${certFingerprint256}\n${timestamp}`
}

export interface Caller {
  name: string
  fingerprint: string
  permissions: Permission[]
  clearance: Clearance
}

export interface Method {
  /** Null: any key that has signed in may call it. Only for what a key may know about itself. */
  permission: Permission | null
  run(params: unknown[], caller: Caller): unknown
}
export type Methods = Record<string, Method>

export interface Activity {
  at: number
  /** The key's name, or the address of someone who did not get in. */
  who: string
  what: string
  outcome: 'ok' | 'denied' | 'failed' | 'refused'
}

export interface ApiStatus {
  listening: { iface: string; address: string; error: string | null }[]
  fingerprint: string | null
  sessions: { name: string; address: string; since: number }[]
  activity: Activity[]
}

interface Session {
  socket: WebSocket
  address: string
  since: number
  fingerprint: string
  name: string
}

interface Bound {
  iface: string
  address: string
  server: https.Server | null
  error: string | null
}

/** The addresses to listen on for an interface, by its name. Link-local IPv6
 *  is left out: it cannot be bound without naming the interface again. */
export function addressesOf(iface: string): string[] {
  return (networkInterfaces()[iface] ?? []).filter((a) => !(a.family === 'IPv6' && a.address.toLowerCase().startsWith('fe80'))).map((a) => a.address)
}

export class ApiServer {
  private config: ApiConfig = { enabled: false, port: 0, interfaces: [], keys: [] }
  private cert: ApiCert | null = null
  private fingerprint: string | null = null
  private bound: Bound[] = []
  private readonly sessions = new Set<Session>()
  private readonly sockets = new Set<WebSocket>()
  private readonly failures = new Map<string, { n: number; until: number }>()
  private readonly activity: Activity[] = []
  private retry: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly methods: Methods,
    private readonly resolve: (iface: string) => string[] = addressesOf,
    private readonly changed: () => void = () => undefined
  ) {}

  private note(who: string, what: string, outcome: Activity['outcome']): void {
    this.activity.push({ at: Date.now(), who, what, outcome })
    if (this.activity.length > ACTIVITY_KEPT) this.activity.splice(0, this.activity.length - ACTIVITY_KEPT)
    this.changed()
  }

  status(): ApiStatus {
    return {
      listening: this.bound.map((b) => ({ iface: b.iface, address: b.address, error: b.error })),
      fingerprint: this.fingerprint,
      sessions: [...this.sessions].map((s) => ({ name: s.name, address: s.address, since: s.since })),
      activity: [...this.activity].reverse()
    }
  }

  /** Make the listening match the settings: all of it torn down and put up
   *  again when where it listens changed; keys and permissions take effect
   *  where they are, with no restart. */
  async apply(config: ApiConfig, cert: ApiCert | null): Promise<void> {
    const was = this.config
    const moved =
      config.enabled !== was.enabled || config.port !== was.port || config.interfaces.join('\n') !== was.interfaces.join('\n') || cert?.certPem !== this.cert?.certPem
    this.config = config
    this.cert = cert
    this.fingerprint = cert ? certFingerprint(cert.certPem) : null
    // A key that is gone takes its connections with it.
    for (const s of [...this.sessions]) if (!config.keys.some((k) => k.fingerprint === s.fingerprint)) s.socket.close(4001, 'this key was removed')
    if (!moved) return
    await this.close()
    if (!config.enabled || !cert) return
    this.listen()
    this.retry = setInterval(() => this.listen(), REBIND_MS)
    this.retry.unref()
  }

  /** Listen wherever the settings say and nothing is listening yet. Called
   *  again on a timer: an interface that was not up at start (a VPN) is picked
   *  up when it appears. */
  private listen(): void {
    if (!this.cert) return
    const want: { iface: string; address: string }[] = []
    for (const iface of this.config.interfaces) {
      const addresses = this.resolve(iface)
      if (addresses.length === 0) want.push({ iface, address: '' })
      for (const address of addresses) want.push({ iface, address })
    }
    const before = JSON.stringify(this.bound.map((b) => [b.iface, b.address, b.error]))
    // Drop what is no longer wanted (an address that went away), and the placeholders.
    for (const b of this.bound.filter((b) => !want.some((w) => w.iface === b.iface && w.address === b.address) || !b.server)) {
      b.server?.close()
      this.bound.splice(this.bound.indexOf(b), 1)
    }
    for (const w of want) {
      if (this.bound.some((b) => b.iface === w.iface && b.address === w.address)) continue
      const entry: Bound = { ...w, server: null, error: w.address ? null : 'this interface has no address right now' }
      this.bound.push(entry)
      if (!w.address) continue
      const server = https.createServer({ cert: this.cert.certPem, key: this.cert.keyPem, minVersion: 'TLSv1.3' }, (_req, res) => {
        res.writeHead(426, { 'content-type': 'text/plain' }).end('This is a WebSocket API.\n')
      })
      const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE })
      wss.on('connection', (socket, req) => this.connected(socket, req.socket.remoteAddress ?? 'unknown'))
      // ws re-emits the server's errors; without a listener a failed bind would throw.
      wss.on('error', () => undefined)
      server.on('error', (e: Error) => {
        entry.error = e.message
        entry.server = null
        this.changed()
      })
      server.listen(this.config.port, w.address, () => {
        entry.error = null
        this.changed()
      })
      entry.server = server
    }
    if (JSON.stringify(this.bound.map((b) => [b.iface, b.address, b.error])) !== before) this.changed()
  }

  private async close(): Promise<void> {
    if (this.retry) clearInterval(this.retry)
    this.retry = null
    for (const s of this.sockets) s.terminate()
    this.sockets.clear()
    this.sessions.clear()
    const servers = this.bound.map((b) => b.server).filter((s): s is https.Server => s !== null)
    this.bound = []
    await Promise.all(servers.map((s) => new Promise<void>((done) => s.close(() => done()))))
  }

  async stop(): Promise<void> {
    await this.close()
  }

  /** Tell every signed-in key that holds `permission` that something happened. */
  broadcast(event: string, permission: Permission): void {
    const text = JSON.stringify({ event })
    for (const s of this.sessions) {
      if (this.keyOf(s)?.permissions.includes(permission) && s.socket.readyState === s.socket.OPEN) s.socket.send(text)
    }
  }

  private allowed(key: ApiKey, method: Method): boolean {
    return method.permission === null || key.permissions.includes(method.permission)
  }

  private keyOf(s: Session): ApiKey | undefined {
    return this.config.keys.find((k) => k.fingerprint === s.fingerprint)
  }

  private connected(socket: WebSocket, address: string): void {
    const now = Date.now()
    const failed = this.failures.get(address)
    if (failed && failed.until > now) {
      this.note(address, 'connect', 'refused')
      return socket.close(4008, 'too many failed sign-ins; wait a minute')
    }
    if (this.sockets.size >= MAX_CONNECTIONS) {
      this.note(address, 'connect', 'refused')
      return socket.close(4009, 'too many connections')
    }
    this.sockets.add(socket)
    const nonce = randomBytes(32).toString('hex')
    let session: Session | null = null
    const fail = (why: string): void => {
      const f = this.failures.get(address) ?? { n: 0, until: 0 }
      f.n++
      if (f.n >= MAX_FAILURES) {
        f.until = Date.now() + LOCKOUT_MS
        f.n = 0
      }
      this.failures.set(address, f)
      this.note(address, `sign in: ${why}`, 'refused')
      // One answer for every reason: which keys exist is not a stranger's to learn.
      socket.send(JSON.stringify({ type: 'error', error: 'not signed in' }))
      socket.close(4003, 'not signed in')
    }
    const timer = setTimeout(() => !session && fail('no answer in time'), AUTH_WITHIN_MS)
    socket.on('close', () => {
      clearTimeout(timer)
      this.sockets.delete(socket)
      if (session) {
        this.sessions.delete(session)
        this.note(session.name, 'disconnected', 'ok')
      }
    })
    socket.on('error', () => undefined)
    socket.on('message', (data, isBinary) => {
      const raw = isBinary ? null : Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[])
      if (!session) {
        if (!raw || raw.length > MAX_UNAUTHENTICATED) return fail('not a sign-in message')
        let m: Record<string, unknown>
        try {
          m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        } catch {
          return fail('not JSON')
        }
        if (m.type !== 'auth' || typeof m.key !== 'string' || typeof m.timestamp !== 'number') return fail('not a sign-in message')
        if (Math.abs(Date.now() - m.timestamp) > AUTH_WINDOW_MS) return fail(`its clock is ${Math.round((m.timestamp - Date.now()) / 1000)} s from this one`)
        const key = this.config.keys.find((k) => k.fingerprint === m.key)
        const parsed = key ? parseSshKey(key.line) : null
        if (!key || !parsed) return fail(`unknown key ${m.key.slice(0, 60)}`)
        if (!verifySsh(parsed.raw, authMessage(nonce, this.fingerprint ?? '', m.timestamp), m.signature)) return fail(`bad signature for ${key.name}`)
        clearTimeout(timer)
        this.failures.delete(address)
        session = { socket, address, since: Date.now(), fingerprint: key.fingerprint, name: key.name }
        this.sessions.add(session)
        this.note(key.name, `signed in from ${address}`, 'ok')
        socket.send(
          JSON.stringify({
            type: 'ready',
            name: key.name,
            permissions: key.permissions,
            clearance: describeClearance(key.clearance),
            methods: Object.keys(this.methods).filter((name) => this.allowed(key, this.methods[name]!))
          })
        )
        return
      }
      void this.call(session, raw)
    })
    socket.send(JSON.stringify({ type: 'hello', v: API_VERSION, nonce }))
  }

  private async call(session: Session, raw: Buffer | null): Promise<void> {
    const { socket } = session
    const answer = (id: unknown, body: Record<string, unknown>): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ id, ...body }))
    }
    let m: Record<string, unknown>
    try {
      if (!raw) throw new Error('binary')
      m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    } catch {
      return answer(null, { error: { code: 'bad-request', message: 'a request is one JSON text message' } })
    }
    const id = typeof m.id === 'number' || typeof m.id === 'string' ? m.id : null
    const name = typeof m.method === 'string' ? m.method : ''
    const params = m.params === undefined ? [] : m.params
    const method = Object.hasOwn(this.methods, name) ? this.methods[name] : undefined
    if (id === null || !Array.isArray(params)) return answer(id, { error: { code: 'bad-request', message: 'a request has an id, a method and params as a list' } })
    const key = this.keyOf(session)
    if (!key) return socket.close(4001, 'this key was removed')
    if (!method) {
      this.note(key.name, name.slice(0, 60) || '(no method)', 'failed')
      return answer(id, { error: { code: 'unknown-method', message: `no method called ${name.slice(0, 60)}` } })
    }
    if (!this.allowed(key, method)) {
      this.note(key.name, name, 'denied')
      return answer(id, { error: { code: 'forbidden', message: `missing ${method.permission} permission` } })
    }
    try {
      const result = await method.run(params, { name: key.name, fingerprint: key.fingerprint, permissions: key.permissions, clearance: key.clearance })
      this.note(key.name, name, 'ok')
      answer(id, { result: result === undefined ? null : result })
    } catch (e) {
      this.note(key.name, name, 'failed')
      answer(id, { error: { code: 'failed', message: String((e as Error)?.message ?? e).slice(0, 500) } })
    }
  }
}
