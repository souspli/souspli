#!/usr/bin/env node
// A small client for the Souspli desktop API (docs/use/api.md): signs in with
// an ed25519 SSH key and makes one call, or prints events with --listen.
//
//   node scripts/api-client.mjs --url wss://100.x.y.z:7443 --cert souspli-api.crt \
//        [--key ~/.ssh/id_ed25519] feed '{"limit":5}'
//
// --cert is the certificate copied from the API page. It is the only thing
// trusted: the connection is refused if the server shows any other.
import { X509Certificate, createPrivateKey, createHash, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i < 0 ? fallback : args.splice(i, 2)[1]
}
const flag = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args.splice(i, 1).length > 0
}
const url = opt('url')
const certPath = opt('cert')
const keyPath = opt('key', join(homedir(), '.ssh', 'id_ed25519'))
const listen = flag('listen')
const [method, ...rest] = args
if (!url || !certPath || (!method && !listen)) {
  console.error('usage: api-client.mjs --url wss://host:7443 --cert server.crt [--key id_ed25519] [--listen] method [json-param…]')
  process.exit(2)
}

/** The seed and public key out of an unencrypted OpenSSH ed25519 private key file. */
function readSshKey(path) {
  const body = readFileSync(path, 'utf8').replace(/-----(BEGIN|END) OPENSSH PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  const b = Buffer.from(body, 'base64')
  if (b.subarray(0, 15).toString('latin1') !== 'openssh-key-v1\0') throw new Error('not an OpenSSH private key file')
  let at = 15
  const str = () => {
    const n = b.readUInt32BE(at)
    at += 4 + n
    return b.subarray(at - n, at)
  }
  if (str().toString() !== 'none') throw new Error('this key has a passphrase; this small client reads only keys without one')
  str() // kdf name
  str() // kdf options
  at += 4 // number of keys
  const blob = str() // the public key, as in id_ed25519.pub
  const priv = str()
  at = priv.byteOffset - b.byteOffset + 8 // past the two check numbers
  if (str().toString() !== 'ssh-ed25519') throw new Error('not an ed25519 key')
  str() // public
  const seed = str().subarray(0, 32)
  return {
    fingerprint: 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, ''),
    key: createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
  }
}

const certPem = readFileSync(certPath, 'utf8')
const pinned = new X509Certificate(certPem).fingerprint256
const ssh = readSshKey(keyPath)
// Trust that certificate and no other, by whatever address it was reached.
const ws = new WebSocket(url, { ca: [certPem], checkServerIdentity: (_host, cert) => (cert.fingerprint256 === pinned ? undefined : new Error('not the pinned certificate')) })
ws.on('error', (e) => (console.error(`connection failed: ${e.message}`), process.exit(1)))
ws.on('close', (code, reason) => (code === 1000 || code === 1005 ? process.exit(process.exitCode ?? 0) : (console.error(`closed: ${code} ${reason}`), process.exit(1))))
ws.on('message', (data) => {
  const m = JSON.parse(String(data))
  if (m.type === 'hello') {
    const timestamp = Date.now()
    const message = `souspli-api-auth-v${m.v}\n${m.nonce}\n${pinned}\n${timestamp}`
    return ws.send(JSON.stringify({ type: 'auth', key: ssh.fingerprint, timestamp, signature: sign(null, Buffer.from(message), ssh.key).toString('base64') }))
  }
  if (m.type === 'ready') {
    if (!method) {
      const words = m.clearance.codewords.map((c) => `${c.codeword} up to ${c.level}`).join(', ')
      return console.error(`signed in as ${m.name}; may: ${m.permissions.join(', ') || 'nothing'}; cleared to ${m.clearance.level}${words ? `, and ${words}` : ''}; methods: ${m.methods.join(', ')}`)
    }
    return ws.send(JSON.stringify({ id: 1, method, params: rest.map((p) => JSON.parse(p)) }))
  }
  if (m.type === 'error') return console.error(m.error)
  if (m.event) return console.log(JSON.stringify(m))
  if (m.error) {
    console.error(`${m.error.code}: ${m.error.message}`)
    process.exitCode = 1
  } else console.log(typeof m.result === 'string' ? m.result : JSON.stringify(m.result, null, 2))
  if (!listen) ws.close()
})
