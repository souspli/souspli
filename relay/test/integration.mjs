// Drives the REAL relay -- the Worker and its Durable Object, in workerd via
// `wrangler dev` -- over real WebSockets, the way the app does. The unit tests
// cover what an event is; this covers what the room does with one.
//
//   npm run test:integration
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'

const PORT = 8798
const URL = `ws://127.0.0.1:${PORT}`
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (s) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const NOW = Math.floor(Date.now() / 1000)

function sign(priv, partial = {}) {
  const base = {
    pubkey: hex(schnorr.getPublicKey(priv)),
    created_at: NOW,
    kind: 3400,
    tags: [['t', 'thing'], ['x', hex(sha256(new TextEncoder().encode(String(Math.random()))))], ['thing-type', 'comment']],
    content: 'QUJD',
    ...partial
  }
  const id = hex(sha256(new TextEncoder().encode(JSON.stringify([0, base.pubkey, base.created_at, base.kind, base.tags, base.content]))))
  return { ...base, id, sig: hex(schnorr.sign(unhex(id), priv)) }
}

/** A socket that records every frame, with a way to wait for one. */
async function connect() {
  const ws = new WebSocket(URL)
  const frames = []
  ws.addEventListener('message', (m) => frames.push(JSON.parse(m.data)))
  await new Promise((res, rej) => {
    ws.addEventListener('open', res)
    ws.addEventListener('error', () => rej(new Error('could not connect')))
  })
  const waitFor = async (pred, what) => {
    for (let i = 0; i < 100; i++) {
      const hit = frames.find(pred)
      if (hit) return hit
      await sleep(50)
    }
    throw new Error(`timed out waiting for ${what}; saw ${JSON.stringify(frames).slice(0, 400)}`)
  }
  return { ws, frames, waitFor, send: (f) => ws.send(typeof f === 'string' ? f : JSON.stringify(f)), close: () => ws.close() }
}

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok    ${name}`)
  } catch (e) {
    failures++
    console.log(`  FAIL  ${name}\n        ${e.message}`)
  }
}
const eq = (got, want, what) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
}

// A throwaway storage dir, so every run starts from an empty room.
const state = mkdtempSync(join(tmpdir(), 'souspli-relay-'))
// The operator's publishing bot: exempt from the hourly limits.
const trusted = schnorr.utils.randomSecretKey()
// The operator, who may take things down.
const operator = schnorr.utils.randomSecretKey()
const dev = spawn(
  'npx',
  ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', state, '--local-upstream', `127.0.0.1:${PORT}`, '--upstream-protocol', 'http', '--var', 'EVENTS_PER_PUBKEY_PER_HOUR:4', '--var', 'MAX_EVENTS:6', '--var', `TRUSTED_PUBKEYS:${hex(schnorr.getPublicKey(trusted))}`, '--var', `ADMIN_PUBKEYS:${hex(schnorr.getPublicKey(operator))}`],
  // Its own process group: wrangler starts workerd as a child, and killing only
  // the parent leaves the runtime holding the port for the next run.
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } }
)
let log = ''
dev.stdout.on('data', (d) => (log += d))
dev.stderr.on('data', (d) => (log += d))

try {
  for (let i = 0; i < 90 && !log.includes('Ready on'); i++) await sleep(500)
  if (!log.includes('Ready on')) throw new Error('wrangler dev did not start:\n' + log.slice(-1500))

  const alice = schnorr.utils.randomSecretKey()

  await check('its description gives both content limits, so a deployment can be checked without posting', async () => {
    const info = await (await fetch(`http://127.0.0.1:${PORT}/`, { headers: { Accept: 'application/nostr+json' } })).json()
    eq(info.limitation.max_content_length, 45056, 'the ordinary limit')
    eq(info.limitation.max_content_length_by_thing_type, { 'passport-proof': 225280, 'ballot-vote': 225280 }, 'the allowance for proofs')
  })

  await check('a posted letter is acknowledged, and reaches a subscriber who asked the way the app asks', async () => {
    const reader = await connect()
    reader.send(['REQ', 'things', { kinds: [3400], since: NOW - 60, '#t': ['thing'] }])
    await reader.waitFor((f) => f[0] === 'EOSE', 'EOSE on an empty room')
    const poster = await connect()
    const ev = sign(alice)
    poster.send(['EVENT', ev])
    eq(await poster.waitFor((f) => f[0] === 'OK', 'OK'), ['OK', ev.id, true, ''], 'the acknowledgement')
    const got = await reader.waitFor((f) => f[0] === 'EVENT', 'the live event')
    eq([got[1], got[2].id, got[2].sig], ['things', ev.id, ev.sig], 'what the subscriber received')
    reader.close()
    poster.close()
  })

  await check('stored letters come back OLDEST FIRST, then EOSE -- so a cursor never skips one', async () => {
    const bob = schnorr.utils.randomSecretKey()
    const p = await connect()
    const evs = [NOW - 30, NOW - 10, NOW - 20].map((t) => sign(bob, { created_at: t }))
    for (const ev of evs) p.send(['EVENT', ev])
    for (const ev of evs) await p.waitFor((f) => f[0] === 'OK' && f[1] === ev.id && f[2] === true, 'OK')
    const r = await connect()
    r.send(['REQ', 's', { kinds: [3400], authors: [evs[0].pubkey] }])
    await r.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    eq(r.frames.filter((f) => f[0] === 'EVENT').map((f) => f[2].created_at), [NOW - 30, NOW - 20, NOW - 10], 'order')
    eq(r.frames.at(-1), ['EOSE', 's'], 'EOSE comes last')
    p.close()
    r.close()
  })

  await check('it refuses what it should, and says why', async () => {
    const c = await connect()
    const k = schnorr.utils.randomSecretKey()
    const cases = [
      [sign(k, { kind: 1 }), /kind 3400\) only/],
      [{ ...sign(k), sig: 'f'.repeat(128) }, /does not verify/],
      [sign(k, { content: 'A'.repeat(50_000) }), /post a pointer/],
      [sign(k, { created_at: NOW + 7200 }), /future/],
      [sign(k, { tags: [['x', 'ab'.repeat(32)]] }), /\["t","thing"\]/]
    ]
    for (const [ev, why] of cases) {
      c.send(['EVENT', ev])
      const ok = await c.waitFor((f) => f[0] === 'OK' && f[1] === ev.id, 'a refusal')
      if (ok[2] !== false || !why.test(ok[3])) throw new Error(`expected a refusal matching ${why}, got ${JSON.stringify(ok)}`)
      c.frames.length = 0
    }
    c.send('not json')
    await c.waitFor((f) => f[0] === 'NOTICE', 'a NOTICE for garbage')
    c.close()
  })

  await check('a proof letter of the full allowance gets through, and reaches a subscriber whole', async () => {
    const reader = await connect()
    reader.send(['REQ', 'proofs', { kinds: [3400], since: NOW - 60, '#t': ['thing'], limit: 0 }])
    await reader.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    const poster = await connect()
    const proof = (type, n) => sign(schnorr.utils.randomSecretKey(), { tags: [['t', 'thing'], ['x', hex(sha256(new TextEncoder().encode(String(Math.random()))))], ['thing-type', type]], content: 'A'.repeat(n) })
    const full = proof('passport-proof', 225280)
    poster.send(['EVENT', full])
    eq(await poster.waitFor((f) => f[0] === 'OK' && f[1] === full.id, 'OK for the proof letter'), ['OK', full.id, true, ''], 'the acknowledgement')
    const got = await reader.waitFor((f) => f[0] === 'EVENT' && f[2].id === full.id, 'the proof letter, live')
    eq(got[2].content.length, 225280, 'the content a subscriber received')
    // One byte over is refused by the policy, in words -- not dropped as an oversized frame.
    const over = proof('ballot-vote', 225281)
    poster.send(['EVENT', over])
    const no = await poster.waitFor((f) => f[0] === 'OK' && f[1] === over.id, 'a refusal')
    if (no[2] !== false || !/content over 225280 bytes/.test(no[3])) throw new Error(`expected a refusal for size, got ${JSON.stringify(no)}`)
    // And the same size under another type gets the ordinary limit.
    const plain = proof('comment', 225280)
    poster.send(['EVENT', plain])
    const no2 = await poster.waitFor((f) => f[0] === 'OK' && f[1] === plain.id, 'a refusal')
    if (no2[2] !== false || !/content over 45056 bytes/.test(no2[3])) throw new Error(`expected the ordinary limit, got ${JSON.stringify(no2)}`)
    // A frame no event could need is turned away before it is parsed.
    poster.frames.length = 0
    poster.send(JSON.stringify(['EVENT', { content: 'A'.repeat(400_000) }]))
    await poster.waitFor((f) => f[0] === 'NOTICE' && /too large/.test(f[1]), 'a NOTICE for an oversized frame')
    reader.close()
    poster.close()
  })

  await check('a key can take down what it posted, and only that', async () => {
    const mine = schnorr.utils.randomSecretKey()
    const theirs = schnorr.utils.randomSecretKey()
    const c = await connect()
    const a = sign(mine)
    const b = sign(theirs)
    for (const ev of [a, b]) {
      c.send(['EVENT', ev])
      await c.waitFor((f) => f[0] === 'OK' && f[1] === ev.id && f[2] === true, 'OK')
    }
    const held = async () => {
      c.frames.length = 0
      c.send(['REQ', 'held', { ids: [a.id, b.id] }])
      await c.waitFor((f) => f[0] === 'EOSE', 'EOSE')
      c.send(['CLOSE', 'held'])
      return c.frames.filter((f) => f[0] === 'EVENT').map((f) => f[2].id).sort()
    }
    // Naming someone else's event removes nothing.
    const wrong = sign(mine, { kind: 5, tags: [['e', b.id]], content: '' })
    c.send(['EVENT', wrong])
    eq(await c.waitFor((f) => f[0] === 'OK' && f[1] === wrong.id, 'OK'), ['OK', wrong.id, true, 'deleted: 0'], 'a deletion of another key\'s event')
    eq(await held(), [a.id, b.id].sort(), 'still held')
    // Nor does claiming the owner's key: the signature is not theirs.
    const forged = sign(mine, { kind: 5, tags: [['e', b.id]], content: '' })
    forged.pubkey = b.pubkey
    c.send(['EVENT', forged])
    eq((await c.waitFor((f) => f[0] === 'OK' && f[1] === forged.id, 'OK'))[2], false, 'a deletion under a key that did not sign it')
    // ...not even with an id that is right for the claimed key.
    const claimed = sign(theirs, { kind: 5, tags: [['e', b.id]], content: '' })
    claimed.sig = sign(mine, { kind: 5, tags: [['e', b.id]], content: '' }).sig
    c.send(['EVENT', claimed])
    eq((await c.waitFor((f) => f[0] === 'OK' && f[1] === claimed.id, 'OK'))[2], false, 'a deletion with someone else\'s signature')
    eq(await held(), [a.id, b.id].sort(), 'still held after forgeries')
    // A request naming both removes only the asker's own.
    const right = sign(mine, { kind: 5, tags: [['e', b.id], ['e', a.id]], content: '' })
    c.send(['EVENT', right])
    eq(await c.waitFor((f) => f[0] === 'OK' && f[1] === right.id, 'OK'), ['OK', right.id, true, 'deleted: 1'], 'a deletion of its own event')
    eq(await held(), [b.id], 'held afterwards')
    // The request itself is not kept.
    c.frames.length = 0
    c.send(['REQ', 'dels', { kinds: [5] }])
    await c.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    eq(c.frames.filter((f) => f[0] === 'EVENT').length, 0, 'stored deletions')
    c.close()
  })

  await check('a duplicate is acknowledged but not repeated to subscribers', async () => {
    const k = schnorr.utils.randomSecretKey()
    const ev = sign(k)
    const r = await connect()
    r.send(['REQ', 'd', { authors: [ev.pubkey] }])
    await r.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    const p = await connect()
    p.send(['EVENT', ev])
    await p.waitFor((f) => f[0] === 'OK', 'first OK')
    p.frames.length = 0
    p.send(['EVENT', ev])
    const again = await p.waitFor((f) => f[0] === 'OK', 'second OK')
    if (again[2] !== true || !/duplicate/.test(again[3])) throw new Error(`expected a duplicate OK, got ${JSON.stringify(again)}`)
    await sleep(300)
    eq(r.frames.filter((f) => f[0] === 'EVENT').length, 1, 'times the subscriber heard it')
    r.close()
    p.close()
  })

  await check('one key cannot flood the room (4 an hour in this run)', async () => {
    const k = schnorr.utils.randomSecretKey()
    const c = await connect()
    const results = []
    for (let i = 0; i < 6; i++) {
      const ev = sign(k)
      c.send(['EVENT', ev])
      results.push((await c.waitFor((f) => f[0] === 'OK' && f[1] === ev.id, 'OK'))[2])
    }
    eq(results, [true, true, true, true, false, false], 'accepted / refused')
    c.close()
  })

  await check('a TRUSTED_PUBKEYS key is not rate-limited', async () => {
    const c = await connect()
    const results = []
    for (let i = 0; i < 6; i++) {
      const ev = sign(trusted)
      c.send(['EVENT', ev])
      results.push((await c.waitFor((f) => f[0] === 'OK' && f[1] === ev.id, 'OK'))[2])
    }
    eq(results, [true, true, true, true, true, true], 'all accepted')
    c.close()
  })

  // The way scripts/admin.mjs asks.
  const admin = async (priv, method, params = []) => {
    const body = new TextEncoder().encode(JSON.stringify({ method, params }))
    const ev = sign(priv, { kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['u', `http://127.0.0.1:${PORT}/`], ['method', 'POST'], ['payload', hex(sha256(body))]] })
    const res = await fetch(`http://127.0.0.1:${PORT}/`, { method: 'POST', headers: { 'Content-Type': 'application/nostr+json+rpc', Authorization: `Nostr ${btoa(JSON.stringify(ev))}` }, body })
    return { status: res.status, ...(await res.json()) }
  }
  const holds = async (filter) => {
    const r = await connect()
    r.send(['REQ', 'q', filter])
    await r.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    r.close()
    return r.frames.filter((f) => f[0] === 'EVENT').map((f) => f[2].id)
  }
  // Newer than everything else in the room, which keeps only six.
  const LATE = { created_at: NOW + 100 }
  // A socket each: the same event is offered more than once, and its second
  // answer must not be mistaken for its first.
  const post = async (ev) => {
    const c = await connect()
    c.send(['EVENT', ev])
    const ok = await c.waitFor((f) => f[0] === 'OK' && f[1] === ev.id, 'OK')
    c.close()
    return ok.slice(2)
  }

  await check('the operator takes a letter down, and nobody can post it again', async () => {
    const [mallory, copier] = [schnorr.utils.randomSecretKey(), schnorr.utils.randomSecretKey()]
    const bad = sign(mallory, LATE)
    const x = bad.tags[1][1]
    eq(await post(bad), [true, ''], 'taken at first')
    eq((await admin(mallory, 'banletter', [x])).status, 401, 'somebody who is not the operator')
    eq(await holds({ ids: [bad.id] }), [bad.id], 'still there after that')
    const r = await admin(operator, 'banletter', [x])
    eq([r.status, r.result, r.removed], [200, true, 1], 'the operator')
    eq(await holds({ ids: [bad.id] }), [], 'gone')
    eq(await post(bad), [false, 'blocked: this letter was taken down by the relay'], 'the same event again')
    const again = sign(copier, { ...LATE, tags: bad.tags })
    eq((await post(again))[0], false, 'the same letter from another key')
    eq((await admin(operator, 'listbannedletters')).result, [{ x }], 'the list')
    await admin(operator, 'allowletter', [x])
    eq((await post(again))[0], true, 'after it is restored')
  })

  await check('the operator refuses a key: its posts go, it cannot post, and others are untouched', async () => {
    const [mallory, carol] = [schnorr.utils.randomSecretKey(), schnorr.utils.randomSecretKey()]
    const pub = hex(schnorr.getPublicKey(mallory))
    const [m1, m2, good] = [sign(mallory, LATE), sign(mallory, LATE), sign(carol, LATE)]
    for (const ev of [m1, m2, good]) {
      eq((await post(ev))[0], true, 'taken at first')
    }
    const r = await admin(operator, 'banpubkey', [pub])
    eq([r.result, r.removed], [true, 2], 'both posts removed')
    eq(await holds({ authors: [pub] }), [], 'none left')
    eq(await holds({ ids: [good.id] }), [good.id], "somebody else's stays")
    const m3 = sign(mallory, LATE)
    eq(await post(m3), [false, 'blocked: this key may not post here'], 'a new post')
    eq((await admin(operator, 'listbannedpubkeys')).result, [{ pubkey: pub }], 'the list')
    await admin(operator, 'allowpubkey', [pub])
    eq((await post(m3))[0], true, 'after it is allowed again')
    eq(await holds({ ids: [m1.id] }), [], 'what was removed stays removed')
  })

  await check('a command that is unsigned, stale, or for another body is refused', async () => {
    const url = `http://127.0.0.1:${PORT}/`
    const headers = { 'Content-Type': 'application/nostr+json+rpc' }
    eq((await fetch(url, { method: 'POST', headers, body: '{"method":"listbannedpubkeys"}' })).status, 401, 'unsigned')
    const body = new TextEncoder().encode('{"method":"listbannedpubkeys"}')
    const stale = sign(operator, { kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000) - 600, tags: [['u', url], ['method', 'POST'], ['payload', hex(sha256(body))]] })
    eq((await fetch(url, { method: 'POST', headers: { ...headers, Authorization: `Nostr ${btoa(JSON.stringify(stale))}` }, body })).status, 401, 'stale')
    const other = sign(operator, { kind: 27235, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['u', url], ['method', 'POST'], ['payload', hex(sha256(body))]] })
    eq((await fetch(url, { method: 'POST', headers: { ...headers, Authorization: `Nostr ${btoa(JSON.stringify(other))}` }, body: '{"method":"listbannedletters"}' })).status, 401, 'another body')
    eq((await admin(operator, 'changerelayname', ['x'])).status, 400, 'a method it does not have')
  })

  await check('CLOSE stops a subscription; a fifth subscription is refused', async () => {
    const k = schnorr.utils.randomSecretKey()
    const r = await connect()
    r.send(['REQ', 'a', { authors: [hex(schnorr.getPublicKey(k))] }])
    await r.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    r.send(['CLOSE', 'a'])
    await sleep(150)
    const p = await connect()
    const ev = sign(k)
    p.send(['EVENT', ev])
    await p.waitFor((f) => f[0] === 'OK', 'OK')
    await sleep(300)
    eq(r.frames.filter((f) => f[0] === 'EVENT').length, 0, 'events after CLOSE')
    for (const id of ['1', '2', '3', '4', '5']) r.send(['REQ', id, { kinds: [3400], limit: 0 }])
    await r.waitFor((f) => f[0] === 'CLOSED' && f[1] === '5', 'CLOSED for the fifth')
    r.close()
    p.close()
  })

  await check('only the newest MAX_EVENTS are kept (6 in this run)', async () => {
    const r = await connect()
    r.send(['REQ', 'all', { kinds: [3400] }])
    await r.waitFor((f) => f[0] === 'EOSE', 'EOSE')
    const n = r.frames.filter((f) => f[0] === 'EVENT').length
    if (n > 6) throw new Error(`the room holds ${n} events; retention should cap it at 6`)
    r.close()
  })
} catch (e) {
  failures++
  console.log('FAIL  ' + e.message)
} finally {
  try {
    process.kill(-dev.pid, 'SIGTERM')
  } catch {
    dev.kill('SIGTERM')
  }
  await sleep(500)
  rmSync(state, { recursive: true, force: true })
}
console.log(failures === 0 ? '\nrelay integration: all passed' : `\nrelay integration: ${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
