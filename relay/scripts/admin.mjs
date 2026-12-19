// The operator's commands: take a letter down, refuse a key.
//
//   node scripts/admin.mjs key                      make the operator key, once
//   node scripts/admin.mjs remove <letter hash>...  take letters down, for good
//   node scripts/admin.mjs refuse <letter hash>     refuse the key that posted it, and remove all it posted
//   node scripts/admin.mjs refuse-key <relay key>   the same, naming the key
//   node scripts/admin.mjs allow <relay key>        let a refused key post again
//   node scripts/admin.mjs restore <letter hash>    let a removed letter be posted again
//   node scripts/admin.mjs list                     what is refused
//
// A report from the phone app names the letter: "Letter: <hash>".
//
// RELAY                  the relay's address (default https://relay.souspli.org)
// SOUSPLI_RELAY_ADMIN    the file holding the operator's secret key
//                        (default ~/.config/souspli/relay-admin.key)
//
// See README.md, "The operator's commands".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'

const RELAY = new URL(process.env.RELAY || 'https://relay.souspli.org').href
const KEY_FILE = process.env.SOUSPLI_RELAY_ADMIN || join(homedir(), '.config', 'souspli', 'relay-admin.key')
const HEX64 = /^[0-9a-f]{64}$/
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (s) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))
const fail = (why) => {
  console.error(why)
  process.exit(1)
}

function secret() {
  if (!existsSync(KEY_FILE)) fail(`No operator key at ${KEY_FILE}. Make one with: node scripts/admin.mjs key`)
  const s = readFileSync(KEY_FILE, 'utf8').trim()
  if (!HEX64.test(s)) fail(`${KEY_FILE} does not hold a key`)
  return unhex(s)
}

/** One command, signed for this address and this body, good for a minute. */
async function call(method, params = []) {
  const priv = secret()
  const body = new TextEncoder().encode(JSON.stringify({ method, params }))
  const ev = {
    pubkey: hex(schnorr.getPublicKey(priv)),
    created_at: Math.floor(Date.now() / 1000),
    kind: 27235,
    tags: [['u', RELAY], ['method', 'POST'], ['payload', hex(sha256(body))]],
    content: ''
  }
  ev.id = hex(sha256(new TextEncoder().encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))))
  ev.sig = hex(schnorr.sign(unhex(ev.id), priv))
  const res = await fetch(RELAY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/nostr+json+rpc', Authorization: `Nostr ${Buffer.from(JSON.stringify(ev)).toString('base64')}` },
    body
  })
  const out = await res.json().catch(() => ({ error: `the relay answered ${res.status}, and not in JSON: is it up to date?` }))
  if (out.error) fail(`Refused: ${out.error}`)
  return out
}

/** The relay keys that posted this letter, as the relay has it now. */
async function postersOf(letter) {
  const ws = new WebSocket(RELAY.replace(/^http/, 'ws'))
  const keys = new Set()
  await new Promise((done, broke) => {
    ws.addEventListener('open', () => ws.send(JSON.stringify(['REQ', 'who', { kinds: [3400], '#x': [letter] }])))
    ws.addEventListener('error', () => broke(new Error(`could not reach ${RELAY}`)))
    ws.addEventListener('message', (m) => {
      const f = JSON.parse(m.data)
      if (f[0] === 'EVENT') keys.add(f[2].pubkey)
      if (f[0] === 'EOSE' || f[0] === 'CLOSED') done()
    })
  })
  ws.close()
  return [...keys]
}

const hashes = (args, what) => {
  const list = args.map((a) => a.toLowerCase())
  if (list.length === 0 || !list.every((a) => HEX64.test(a))) fail(`Give ${what}: 64 hex characters.`)
  return list
}

const [cmd, ...args] = process.argv.slice(2)
if (cmd === 'key') {
  if (existsSync(KEY_FILE)) fail(`${KEY_FILE} already holds a key. Its public key:\n${hex(schnorr.getPublicKey(secret()))}`)
  const priv = schnorr.utils.randomSecretKey()
  mkdirSync(dirname(KEY_FILE), { recursive: true, mode: 0o700 })
  writeFileSync(KEY_FILE, hex(priv) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(`The secret key is in ${KEY_FILE}. Keep a copy somewhere safe; whoever has it can remove anything from the relay.`)
  console.log(`\nPut this public key in ADMIN_PUBKEYS in wrangler.jsonc, and deploy:\n${hex(schnorr.getPublicKey(priv))}`)
} else if (cmd === 'remove') {
  for (const x of hashes(args, 'one or more letter hashes')) {
    const r = await call('banletter', [x])
    console.log(`${x}: removed ${r.removed} cop${r.removed === 1 ? 'y' : 'ies'}, and it will not be taken again`)
  }
} else if (cmd === 'refuse') {
  const [x] = hashes(args.slice(0, 1), 'a letter hash')
  const keys = await postersOf(x)
  if (keys.length === 0) fail('The relay holds no such letter. If you know the relay key, use refuse-key.')
  if (keys.length > 1) fail(`More than one key posted that letter, so it does not say whose it is:\n${keys.join('\n')}\nChoose with refuse-key.`)
  const r = await call('banpubkey', [keys[0]])
  console.log(`${keys[0]} may no longer post. Removed ${r.removed} of its posts.`)
} else if (cmd === 'refuse-key') {
  const [k] = hashes(args.slice(0, 1), 'a relay key')
  const r = await call('banpubkey', [k])
  console.log(`${k} may no longer post. Removed ${r.removed} of its posts.`)
} else if (cmd === 'allow') {
  const [k] = hashes(args.slice(0, 1), 'a relay key')
  await call('allowpubkey', [k])
  console.log(`${k} may post again. What was removed stays removed.`)
} else if (cmd === 'restore') {
  const [x] = hashes(args.slice(0, 1), 'a letter hash')
  await call('allowletter', [x])
  console.log(`${x} may be posted again. The relay no longer has it: somebody must post it.`)
} else if (cmd === 'list') {
  const keys = (await call('listbannedpubkeys')).result
  const letters = (await call('listbannedletters')).result
  console.log(`Refused keys (${keys.length}):\n${keys.map((k) => '  ' + k.pubkey).join('\n')}`)
  console.log(`Removed letters (${letters.length}):\n${letters.map((l) => '  ' + l.x).join('\n')}`)
} else {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
  process.exit(cmd ? 1 : 0)
}
