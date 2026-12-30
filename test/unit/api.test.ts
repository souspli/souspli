import { ed25519 } from '@noble/curves/ed25519.js'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { certFingerprint, makeCert, type ApiCert } from '../../src/shell/api/cert.js'
import { LEVELS, UNCLEARED, banner, cleanCodeword, cleanClearance, cleanMarking, describeClearance, mayAccess, type Clearance, type Marking } from '../../src/shell/api/classification.js'
import { ApiStore, PERMISSIONS, cleanConfig, type ApiConfig, type Permission } from '../../src/shell/api/config.js'
import { METHOD_PERMISSIONS, buildMethods, deniedTo, names, scrub, withhold } from '../../src/shell/api/methods.js'
import { ApiServer, authMessage, type Caller, type Methods } from '../../src/shell/api/server.js'
import { parseSshKey, verifySsh } from '../../src/shell/api/ssh.js'

/** An SSH public key line for an ed25519 secret, as ssh-keygen would write it. */
function sshLine(secret: Uint8Array, comment = 'test@box'): string {
  const pub = ed25519.getPublicKey(secret)
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.from(pub)])
  return `ssh-ed25519 ${blob.toString('base64')} ${comment}`
}
/** Trust this certificate and no other, whatever name it was reached by: what a
 *  client that pins the certificate does. (ws types the check as a boolean;
 *  Node's is "undefined or an Error".) */
const trusting = (c: { certPem: string }): never => ({ ca: [c.certPem], checkServerIdentity: () => undefined }) as never
const ALICE = new Uint8Array(32).fill(7)
const MALLORY = new Uint8Array(32).fill(9)

describe('SSH keys as logins', () => {
  it('reads an ed25519 public key line and names it as ssh-keygen does', () => {
    // ssh-keygen -lf of this exact line prints this fingerprint.
    const k = parseSshKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOqD4t0v0Ur6lsS6iD3pJq0QmDCm2MtcD2lYt6LGl8Qh somebody@laptop')!
    expect(k.raw).toHaveLength(32)
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    expect(k.comment).toBe('somebody@laptop')
    expect(parseSshKey(sshLine(ALICE))!.raw).toEqual(ed25519.getPublicKey(ALICE))
  })

  it('refuses anything that is not one', () => {
    for (const bad of ['', 'ssh-rsa AAAAB3NzaC1yc2E= x', 'ssh-ed25519', 'ssh-ed25519 not-base64!', 'ssh-ed25519 AAAA', 'command="x" ' + sshLine(ALICE), 42, null]) {
      expect(parseSshKey(bad)).toBeNull()
    }
    // The right length with the wrong type name inside.
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25518'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)])
    expect(parseSshKey(`ssh-ed25519 ${blob.toString('base64')}`)).toBeNull()
  })

  it('verifies a signature by that key and no other', () => {
    const sig = Buffer.from(ed25519.sign(new TextEncoder().encode('hello'), ALICE)).toString('base64')
    expect(verifySsh(ed25519.getPublicKey(ALICE), 'hello', sig)).toBe(true)
    expect(verifySsh(ed25519.getPublicKey(ALICE), 'hellp', sig)).toBe(false)
    expect(verifySsh(ed25519.getPublicKey(MALLORY), 'hello', sig)).toBe(false)
    expect(verifySsh(ed25519.getPublicKey(ALICE), 'hello', 'AAAA')).toBe(false)
    expect(verifySsh(ed25519.getPublicKey(ALICE), 'hello', undefined)).toBe(false)
  })
})

describe('the API’s settings', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('starts off, with no keys, and comes back as it was saved', () => {
    dir = mkdtempSync(join(tmpdir(), 'api-'))
    const store = new ApiStore(join(dir, 'api'))
    expect(store.load()).toEqual({ enabled: false, port: 7443, interfaces: [], keys: [] })
    store.save({ enabled: true, port: 9000, interfaces: ['tailscale0'], keys: [{ name: 'Alice', line: sshLine(ALICE), fingerprint: 'x', permissions: ['READ', 'PERF'], clearance: { level: 2, codewords: { tinman: 'secret', 'bad word!': 1, OZ: 9 } } as never, added: 5 }] })
    const back = store.load()
    expect(back).toMatchObject({ enabled: true, port: 9000, interfaces: ['tailscale0'] })
    // The fingerprint is worked out from the key, never taken from the file.
    expect(back.keys).toEqual([{ name: 'Alice', line: sshLine(ALICE), fingerprint: parseSshKey(sshLine(ALICE))!.fingerprint, permissions: ['READ', 'PERF'], clearance: { level: 2, codewords: { TINMAN: 2 } }, added: 5 }])
    if (process.platform !== 'win32') expect(statSync(join(dir, 'api', 'config.json')).mode & 0o077).toBe(0)
  })

  it('drops what it does not understand, and is off when the file is nonsense', () => {
    const c = cleanConfig({ enabled: 'yes', port: 80, interfaces: ['eth0', 7, 'eth0'], keys: [{ line: 'ssh-rsa AAAA' }, { line: sshLine(ALICE), permissions: ['READ', 'EVERYTHING', '*'] }, { line: sshLine(ALICE) }] })
    expect(c.enabled).toBe(false)
    expect(c.port).toBe(7443)
    expect(c.interfaces).toEqual(['eth0'])
    expect(c.keys).toHaveLength(1)
    expect(c.keys[0]!.permissions).toEqual(['READ'])
    expect(cleanConfig('garbage')).toEqual({ enabled: false, port: 7443, interfaces: [], keys: [] })
  })
})

describe('the API server', () => {
  let cert: ApiCert
  let other: ApiCert
  let server: ApiServer
  let port = 0
  const calls: string[] = []
  const methods: Methods = {
    feed: { permission: 'READ', run: (params) => ({ rows: ['a letter'], asked: params }) },
    perf: { permission: 'PERF', run: () => 'a report' },
    delete: { permission: 'DELETE', run: () => void calls.push('delete') },
    breaks: { permission: 'READ', run: () => Promise.reject(new Error('it broke')) }
  }
  const config = (keys: { secret: Uint8Array; name: string; permissions: Permission[]; clearance?: Clearance }[], more: Partial<ApiConfig> = {}): ApiConfig => ({
    enabled: true,
    port,
    interfaces: ['lo-test'],
    keys: keys.map((k) => ({ name: k.name, line: sshLine(k.secret), fingerprint: parseSshKey(sshLine(k.secret))!.fingerprint, permissions: k.permissions, clearance: k.clearance ?? UNCLEARED, added: 0 })),
    ...more
  })

  beforeAll(async () => {
    cert = await makeCert(['souspli-test'])
    other = await makeCert(['souspli-test'])
    port = 20000 + Math.floor(Math.random() * 20000)
  })
  afterEach(async () => {
    await server?.stop()
    calls.length = 0
  })
  afterAll(() => undefined)

  const start = async (c: ApiConfig, withCert: ApiCert | null = cert): Promise<void> => {
    server = new ApiServer(methods, (iface) => (iface === 'lo-test' ? ['127.0.0.1'] : []))
    await server.apply(c, withCert)
    await expect.poll(() => server.status().listening.some((l) => l.address === '127.0.0.1' && !l.error) || !c.enabled || !withCert).toBe(true)
  }

  /** A client: connects trusting `trust`, and signs in with `secret`. */
  function connect(opts: { secret?: Uint8Array; trust?: ApiCert; signFor?: string; timestamp?: number; fingerprintOf?: Uint8Array } = {}): Promise<{
    ws: WebSocket
    first: Record<string, unknown>
    call: (method: string, params?: unknown[]) => Promise<Record<string, unknown>>
    events: Record<string, unknown>[]
    closed: Promise<number>
  }> {
    const trust = opts.trust ?? cert
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}`, trusting(trust))
      const waiting = new Map<number, (m: Record<string, unknown>) => void>()
      const events: Record<string, unknown>[] = []
      let n = 0
      const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
      ws.on('error', reject)
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as Record<string, unknown>
        if (m.type === 'hello') {
          const secret = opts.secret ?? ALICE
          const timestamp = opts.timestamp ?? Date.now()
          const message = authMessage(String(m.nonce), opts.signFor ?? certFingerprint(trust.certPem), timestamp)
          return ws.send(
            JSON.stringify({
              type: 'auth',
              key: parseSshKey(sshLine(opts.fingerprintOf ?? secret))!.fingerprint,
              timestamp,
              signature: Buffer.from(ed25519.sign(new TextEncoder().encode(message), secret)).toString('base64')
            })
          )
        }
        if (m.type === 'ready' || m.type === 'error') {
          return resolve({
            ws,
            first: m,
            events,
            closed,
            call: (method, params) =>
              new Promise((done) => {
                waiting.set(++n, done)
                ws.send(JSON.stringify({ id: n, method, params }))
              })
          })
        }
        if (m.event) return void events.push(m)
        waiting.get(m.id as number)?.(m)
      })
    })
  }

  it('lets a known key in, tells it what it may do, and answers what it may ask', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]))
    const c = await connect()
    expect(c.first).toEqual({ type: 'ready', name: 'Alice', permissions: ['READ'], clearance: describeClearance(UNCLEARED), methods: ['feed', 'breaks'] })
    expect(await c.call('feed', [{ limit: 2 }])).toEqual({ id: 1, result: { rows: ['a letter'], asked: [{ limit: 2 }] } })
    expect(await c.call('perf')).toEqual({ id: 2, error: { code: 'forbidden', message: 'missing PERF permission' } })
    expect(await c.call('delete')).toEqual({ id: 3, error: { code: 'forbidden', message: 'missing DELETE permission' } })
    expect(calls).toEqual([]) // refused before it ran
    expect(await c.call('nope')).toMatchObject({ error: { code: 'unknown-method' } })
    expect(await c.call('constructor')).toMatchObject({ error: { code: 'unknown-method' } })
    expect(await c.call('breaks')).toEqual({ id: 6, error: { code: 'failed', message: 'it broke' } })
    expect(server.status().sessions).toMatchObject([{ name: 'Alice' }])
    expect(server.status().activity.map((a) => `${a.what}:${a.outcome}`)).toEqual(expect.arrayContaining(['feed:ok', 'perf:denied', 'delete:denied']))
    c.ws.close()
  })

  it('turns away a key it does not know, a wrong signature, and a stale one, all with one answer', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]))
    const stranger = await connect({ secret: MALLORY })
    expect(stranger.first).toEqual({ type: 'error', error: 'not signed in' })
    expect(await stranger.closed).toBe(4003)
    // Alice's name on it, Mallory's signature.
    expect((await connect({ secret: MALLORY, fingerprintOf: ALICE })).first).toEqual({ type: 'error', error: 'not signed in' })
    expect((await connect({ timestamp: Date.now() - 10 * 60_000 })).first).toEqual({ type: 'error', error: 'not signed in' })
    expect(server.status().sessions).toEqual([])
    expect(server.status().activity.filter((a) => a.outcome === 'refused')).toHaveLength(3)
  })

  it('is not signed into by a signature made for another certificate', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]))
    // What a client would sign after connecting to somebody in the middle.
    const relayed = await connect({ signFor: certFingerprint(other.certPem) })
    expect(relayed.first).toEqual({ type: 'error', error: 'not signed in' })
  })

  it('shuts out an address that keeps failing', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]))
    for (let i = 0; i < 5; i++) await (await connect({ secret: MALLORY })).closed
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, trusting(cert))
    expect(await new Promise<number>((r) => ws.on('close', (code) => r(code)))).toBe(4008)
  })

  it('takes a change of permissions at the next call, and a removed key at once', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]))
    const c = await connect()
    expect(await c.call('perf')).toMatchObject({ error: { code: 'forbidden' } })
    await server.apply(config([{ secret: ALICE, name: 'Alice', permissions: ['PERF'] }]), cert)
    expect(await c.call('perf')).toMatchObject({ result: 'a report' })
    expect(await c.call('feed')).toMatchObject({ error: { code: 'forbidden' } })
    await server.apply(config([]), cert)
    expect(await c.closed).toBe(4001)
  })

  it('tells signed-in keys with the permission that something changed', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }, { secret: MALLORY, name: 'Perf only', permissions: ['PERF'] }]))
    const reader = await connect()
    const other = await connect({ secret: MALLORY })
    server.broadcast('feed-changed', 'READ')
    await expect.poll(() => reader.events).toEqual([{ event: 'feed-changed' }])
    expect(other.events).toEqual([])
    reader.ws.close()
    other.ws.close()
  })

  it('does not listen when it is off, and stops when it is turned off', async () => {
    await start(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }], { enabled: false }))
    expect(server.status().listening).toEqual([])
    await expect(connect()).rejects.toThrow(/ECONNREFUSED/)
    await server.apply(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }]), cert)
    await expect.poll(() => server.status().listening.some((l) => !l.error && l.address)).toBe(true)
    const c = await connect()
    await server.apply(config([{ secret: ALICE, name: 'Alice', permissions: ['READ'] }], { enabled: false }), cert)
    await c.closed
    await expect(connect()).rejects.toThrow(/ECONNREFUSED/)
  })

  it('says so when an interface has no address, and is a certificate a client can pin', async () => {
    await start(config([], { interfaces: ['lo-test', 'not-there'] }))
    expect(server.status().listening).toEqual(
      expect.arrayContaining([
        { iface: 'lo-test', address: '127.0.0.1', error: null },
        { iface: 'not-there', address: '', error: 'this interface has no address right now' }
      ])
    )
    expect(server.status().fingerprint).toBe(certFingerprint(cert.certPem))
    // A client that trusts a different certificate does not get as far as hello.
    await expect(connect({ trust: other })).rejects.toThrow()
  })
})

describe('the API’s methods', () => {
  const made: [string, unknown[]][] = []
  const feed = { rows: [{ hash: 'a', sealed: false }, { hash: 'b', sealed: true }], nested: { list: [{ sealed: true }, { title: 'open' }] }, total: 2 }
  const build = (): Methods =>
    buildMethods(
      (channel, params) => (made.push([channel, params]), channel === 'shell:feed-page' ? feed : 'done'),
      () => true,
      () => 'the report'
    )
  const caller = (...permissions: Permission[]): Caller => ({ name: 'x', fingerprint: 'f', permissions, clearance: UNCLEARED })

  it('refuses to exist with a method for a call the app does not have', () => {
    expect(() => buildMethods(() => null, (c) => c !== 'shell:delete', () => '')).toThrow(/delete/)
  })

  it('leaves private letters out of what READ is shown, unless the key holds PRIVATE', async () => {
    const m = build()
    expect(await m.feed!.run([{}], caller('READ'))).toEqual({ rows: [{ hash: 'a', sealed: false }], nested: { list: [{ title: 'open' }] }, total: 2 })
    expect(await m.feed!.run([{}], caller('READ', 'PRIVATE'))).toEqual(feed)
    expect(scrub([{ sealed: true }, 1, 'two', null])).toEqual([1, 'two', null])
  })

  it('will fetch a magnet or an https address, and never a file or a name', async () => {
    const m = build()
    made.length = 0
    for (const bad of ['file:/etc/passwd', '/etc/passwd', 'somebody.eth', 'http://10.0.0.1/x', 42]) {
      await expect(m.fetch!.run([bad], caller('FETCH'))).rejects.toThrow(/magnet/)
    }
    expect(made).toEqual([])
    await m.fetch!.run(['magnet:?xt=urn:btih:abc'], caller('FETCH'))
    expect(made).toEqual([['shell:fetch', ['magnet:?xt=urn:btih:abc']]])
    await expect(m.ingest!.run(['not base64!'], caller('INGEST'))).rejects.toThrow(/base64/)
  })

  it('has none of the calls that would give the program more than it was given', () => {
    const names = Object.keys(METHOD_PERMISSIONS).join(' ')
    for (const never of ['api', 'account', 'update', 'publish', 'draft', 'open', 'menu', 'close']) expect(names).not.toMatch(new RegExp(`\\b${never}`))
    for (const p of Object.values(METHOD_PERMISSIONS)) expect(Object.keys(PERMISSIONS)).toContain(p)
  })

  it('is what the documentation says it is', () => {
    const doc = readFileSync(join(__dirname, '..', '..', 'docs', 'use', 'api.md'), 'utf8')
    for (const p of Object.keys(PERMISSIONS)) {
      const row = doc.split('\n').find((l) => l.startsWith(`| \`${p}\` |`))
      expect(row, p).toBeDefined()
      const listed = [...row!.split('|')[3]!.matchAll(/`([a-z-]+)`/g)].map((x) => x[1]).sort()
      expect(listed, p).toEqual(Object.entries(METHOD_PERMISSIONS).filter(([, q]) => q === p).map(([n]) => n).sort())
    }
  })
})

describe('classification', () => {
  const A = 'a'.repeat(64)
  const B = 'b'.repeat(64)
  const C = 'c'.repeat(64)
  const D = 'd'.repeat(64)
  const mark = (level: number, ...codewords: string[]): Marking => ({ level, codewords })
  const cleared = (level: number, codewords: Record<string, number> = {}): Clearance => ({ level, codewords })

  it('has four levels, lowest first', () => {
    expect([...LEVELS]).toEqual(['UNCLASSIFIED', 'CLASSIFIED', 'SECRET', 'TOP SECRET'])
    expect(banner(mark(2, 'OZ', 'TINMAN'))).toBe('SECRET//OZ//TINMAN')
    expect(banner(mark(0))).toBe('UNCLASSIFIED')
  })

  it('lets a key have a letter with no codeword when its level reaches the letter’s', () => {
    expect(mayAccess(cleared(0), mark(0))).toBe(true)
    expect(mayAccess(cleared(0), mark(1))).toBe(false)
    expect(mayAccess(cleared(2), mark(2))).toBe(true)
    expect(mayAccess(cleared(2), mark(3))).toBe(false)
    expect(mayAccess(cleared(3), mark(3))).toBe(true)
  })

  it('wants every codeword on the letter, each held at the letter’s level or above', () => {
    const tinmanAtSecret = cleared(0, { TINMAN: 2 })
    // Cleared for TINMAN at SECRET: that is what shows it SECRET//TINMAN, whatever its general level.
    expect(mayAccess(tinmanAtSecret, mark(2, 'TINMAN'))).toBe(true)
    expect(mayAccess(tinmanAtSecret, mark(1, 'TINMAN'))).toBe(true)
    expect(mayAccess(tinmanAtSecret, mark(3, 'TINMAN'))).toBe(false)
    // Not read into OZ.
    expect(mayAccess(tinmanAtSecret, mark(1, 'OZ'))).toBe(false)
    expect(mayAccess(tinmanAtSecret, mark(1, 'OZ', 'TINMAN'))).toBe(false)
    expect(mayAccess(cleared(0, { TINMAN: 2, OZ: 1 }), mark(1, 'OZ', 'TINMAN'))).toBe(true)
    expect(mayAccess(cleared(0, { TINMAN: 2, OZ: 1 }), mark(2, 'OZ', 'TINMAN'))).toBe(false)
    // TOP SECRET in general is not being read into a codeword.
    expect(mayAccess(cleared(3), mark(1, 'TINMAN'))).toBe(false)
    // And a codeword does not clear for unmarked-by-codeword letters above the general level.
    expect(mayAccess(tinmanAtSecret, mark(2))).toBe(false)
    // A codeword that happens to be called like an object's own property.
    expect(mayAccess(cleared(3), mark(0, 'CONSTRUCTOR'))).toBe(false)
  })

  it('reads markings and clearances strictly: a wrong marking is refused, a wrong clearance clears for less', () => {
    expect(cleanCodeword(' tin man ')).toBe('TIN-MAN')
    for (const bad of ['', 'TIN/MAN', 'x'.repeat(33), 'secret', 'Top Secret', 7, '-X']) expect(cleanCodeword(bad)).toBeNull()
    expect(cleanMarking({ level: 'secret', codewords: ['tinman', 'OZ', 'tinman'] })).toEqual(mark(2, 'OZ', 'TINMAN'))
    expect(cleanMarking({ level: 'top-secret' })).toEqual(mark(3))
    expect(cleanMarking({ level: 4 })).toBeNull()
    expect(cleanMarking({ level: 1, codewords: ['fine', 'not/fine'] })).toBeNull()
    expect(cleanMarking({ codewords: ['TINMAN'] })).toBeNull()
    expect(cleanClearance({ level: 9, codewords: { tinman: 'secret', 'no/good': 3, OZ: 7 } })).toEqual(cleared(0, { TINMAN: 2 }))
    expect(cleanClearance(null)).toEqual(UNCLEARED)
    expect(describeClearance(cleared(1, { TINMAN: 2 }))).toEqual({ level: 'CLASSIFIED', codewords: [{ codeword: 'TINMAN', level: 'SECRET' }], levels: LEVELS })
  })

  it('withholds every trace of a letter a key is not cleared for', () => {
    const denied = deniedTo(cleared(1), new Map([[A, mark(1)], [B, mark(2)], [C, mark(1, 'TINMAN')]]))
    expect([...denied].sort()).toEqual([B, C])
    expect(names({ hashes: [A, B] }, denied)).toBe(true)
    expect(names([A, 'B', B.toUpperCase()], denied)).toBe(false)
    const answer = { rows: [{ envelopeHash: A }, { envelopeHash: B, title: 'hidden' }, { envelopeHash: D, replyTo: C }, { envelopeHash: D }], latest: B, total: 4 }
    expect(withhold(answer, denied)).toEqual({ rows: [{ envelopeHash: A }, { envelopeHash: D }], latest: null, total: 4 })
    expect(withhold(B, denied)).toBeNull()
  })

  describe('through the API’s methods', () => {
    const markings = new Map<string, Marking>([[B, mark(2)], [C, mark(2, 'TINMAN')]])
    const marked: [string[], Marking][] = []
    const asked: unknown[][] = []
    const m = buildMethods(
      (channel, params) => (asked.push(params), channel === 'shell:feed-page' ? { rows: [{ envelopeHash: A }, { envelopeHash: B }, { envelopeHash: C }], total: 3 } : 'done'),
      () => true,
      () => '',
      { markings: () => markings, mark: (hashes, mk) => (marked.push([hashes, mk]), hashes.length) }
    )
    const as = (clearance: Clearance, ...permissions: Permission[]): Caller => ({ name: 'x', fingerprint: 'f', permissions, clearance })
    const hashes = (v: unknown): string[] => (v as { rows: { envelopeHash: string }[] }).rows.map((r) => r.envelopeHash)

    it('shows each key the feed its clearance covers', async () => {
      expect(hashes(await m.feed!.run([{}], as(UNCLEARED, 'READ')))).toEqual([A])
      expect(hashes(await m.feed!.run([{}], as(cleared(2), 'READ')))).toEqual([A, B])
      expect(hashes(await m.feed!.run([{}], as(cleared(0, { TINMAN: 2 }), 'READ')))).toEqual([A, C])
      expect(hashes(await m.feed!.run([{}], as(cleared(3, { TINMAN: 3 }), 'READ')))).toEqual([A, B, C])
    })

    it('treats a letter the key is not cleared for as not there, whatever the key may otherwise do', async () => {
      asked.length = 0
      const all: Permission[] = ['READ', 'EXPORT', 'DELETE', 'ORGANIZE', 'SHARE', 'POST', 'FORUM']
      for (const [name, params] of [['export', [B]], ['delete', [B]], ['share-start', [C]], ['relay-post', [B]], ['thread', [C]], ['filing', [{ do: 'tag', hashes: [A, B], add: ['x'] }]], ['vote', [B, 'up']]] as const) {
        await expect(m[name]!.run([...params], as(UNCLEARED, ...all)), name).rejects.toThrow('no such letter')
      }
      expect(asked).toEqual([]) // refused before anything ran
      await m.export!.run([B], as(cleared(2), ...all))
      expect(asked).toEqual([[B]])
    })

    it('tells a key its own clearance, with no permission at all', async () => {
      expect(m.clearance!.permission).toBeNull()
      expect(await m.clearance!.run([], as(cleared(1, { TINMAN: 2 })))).toEqual({ level: 'CLASSIFIED', codewords: [{ codeword: 'TINMAN', level: 'SECRET' }], levels: LEVELS })
    })

    it('lists markings to a key only for letters it may have', async () => {
      expect(await m.markings!.run([], as(UNCLEARED, 'READ'))).toEqual([])
      expect(await m.markings!.run([], as(cleared(2), 'READ'))).toEqual([{ envelopeHash: B, level: 2, codewords: [], banner: 'SECRET' }])
      await expect(m.markings!.run([[B]], as(UNCLEARED, 'READ'))).rejects.toThrow('no such letter')
    })

    it('lets a key mark what it can see, with a marking it could still see', async () => {
      marked.length = 0
      const key = as(cleared(1, { TINMAN: 2 }), 'CLASSIFY')
      expect(await m.classify!.run([[A], { level: 'SECRET', codewords: ['tinman'] }], key)).toEqual({ marked: 1, banner: 'SECRET//TINMAN' })
      expect(marked).toEqual([[[A], mark(2, 'TINMAN')]])
      // Above itself, or into a codeword it does not hold: it would lose the letter, and could hide it from others.
      await expect(m.classify!.run([[A], { level: 'TOP SECRET', codewords: ['TINMAN'] }], key)).rejects.toThrow(/not cleared for TOP SECRET\/\/TINMAN/)
      await expect(m.classify!.run([[A], { level: 'SECRET' }], key)).rejects.toThrow(/not cleared for SECRET/)
      await expect(m.classify!.run([[A], { level: 0, codewords: ['OZ'] }], key)).rejects.toThrow(/not cleared/)
      // A letter it cannot see is not there to be marked down.
      await expect(m.classify!.run([[B], { level: 0 }], key)).rejects.toThrow('no such letter')
      await expect(m.classify!.run([[A], { level: 'ULTRA' }], key)).rejects.toThrow(/not a marking/)
      expect(marked).toHaveLength(1)
    })
  })
})
