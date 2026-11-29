import { describe, it, expect } from 'vitest'
import { X509Certificate } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { LICENCE_ANCHORS, TRUST_ANCHORS } from '../../src/shell/credential/trust.js'
import shipped from '../../src/shell/credential/pins.json'

// The state certificates the app ships. These tests cannot say a certificate is
// the state's own -- trust/README.md records where each came from -- but they do
// catch a file swapped, truncated or left out of the list.

const TRUST = join(__dirname, '..', '..', 'src', 'shell', 'credential', 'trust')
const certs = TRUST_ANCHORS.map((a) => ({ name: a.name, x: new X509Certificate(Buffer.from(a.der)) }))
// Not `subject === issuer`: Canada's keys all share one name, so its link certificates have that too.
const selfSigned = (x: X509Certificate): boolean => x.verify(x.publicKey)

describe('the state certificates the app ships', () => {
  it('holds every certificate file under trust/, and nothing else', () => {
    const files = ['canada', 'netherlands'].flatMap((state) =>
      readdirSync(join(TRUST, state))
        .filter((f) => f.endsWith('.pem'))
        .map((f) => new X509Certificate(readFileSync(join(TRUST, state, f))).fingerprint256)
    )
    expect(certs.map((c) => c.x.fingerprint256).sort()).toEqual(files.sort())
  })

  it('every file matches the hash recorded beside it', () => {
    for (const state of ['canada', 'netherlands']) {
      for (const line of readFileSync(join(TRUST, state, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
        const [hash, file] = line.split(/\s+/) as [string, string]
        expect(createHash('sha256').update(readFileSync(join(TRUST, state, file))).digest('hex'), file).toBe(hash)
      }
    }
  })

  it('holds these self-signed certificates', () => {
    const roots = certs.filter((c) => selfSigned(c.x))
    expect(roots.map((c) => c.name)).toEqual([
      'Canada CSCA 2012', 'Canada CSCA 2017', 'Canada CSCA 2022',
      'Netherlands CSCA 2014', 'Netherlands CSCA 2017', 'Netherlands CSCA 2018', 'Netherlands CSCA 2021', 'Netherlands CSCA 2024'
    ])
  })

  it('every link certificate is signed by an earlier key of the same state and carries the key it is named for', () => {
    const roots = certs.filter((c) => selfSigned(c.x))
    const links = certs.filter((c) => !selfSigned(c.x))
    expect(links).toHaveLength(6)
    for (const link of links) {
      const state = link.name.split(' ')[0]!
      const signer = roots.find((r) => r.name.startsWith(state) && r.name !== link.name && link.x.verify(r.x.publicKey))
      expect(signer, `${link.name}: no shipped certificate of ${state} signed this link`).toBeDefined()
      const named = roots.find((r) => r.name === link.name)!
      expect(link.x.publicKey.export({ type: 'spki', format: 'der' }).equals(named.x.publicKey.export({ type: 'spki', format: 'der' })), link.name).toBe(true)
    }
  })

  it('a registry root is pinned for each state', () => {
    expect(shipped.roots.map((r) => r.name)).toEqual([
      'Canada (CSCA certificates of 2012, 2017 and 2022)',
      'the Netherlands (CSCA certificates of 2014 to 2024)'
    ])
    expect(new Set(shipped.roots.map((r) => r.root)).size).toBe(2)
  })
})

describe('the licence issuer certificates the app ships', () => {
  const LICENCE = join(__dirname, '..', '..', 'src', 'shell', 'credential', 'trust-licence')
  const licence = LICENCE_ANCHORS.map((a) => ({ name: a.name, x: new X509Certificate(Buffer.from(a.der)) }))

  it('holds every certificate file under trust-licence/, each matching its recorded hash', () => {
    const files = readdirSync(join(LICENCE, 'netherlands')).filter((f) => f.endsWith('.pem'))
    expect(licence.map((c) => c.x.fingerprint256).sort()).toEqual(files.map((f) => new X509Certificate(readFileSync(join(LICENCE, 'netherlands', f))).fingerprint256).sort())
    for (const line of readFileSync(join(LICENCE, 'netherlands', 'SHA256SUMS'), 'utf8').trim().split('\n')) {
      const [hash, file] = line.split(/\s+/) as [string, string]
      expect(createHash('sha256').update(readFileSync(join(LICENCE, 'netherlands', file))).digest('hex'), file).toBe(hash)
    }
  })

  it('is three self-signed certificates chained by two links', () => {
    const roots = licence.filter((c) => selfSigned(c.x))
    expect(roots.map((c) => c.name)).toEqual([1, 2, 3].map((n) => `Netherlands driving licences, RDW certificate 0${n}`))
    for (const link of licence.filter((c) => !selfSigned(c.x))) {
      expect(roots.some((r) => r.name !== link.name && link.x.verify(r.x.publicKey)), link.name).toBe(true)
      const named = roots.find((r) => r.name === link.name)!
      expect(link.x.publicKey.export({ type: 'spki', format: 'der' }).equals(named.x.publicKey.export({ type: 'spki', format: 'der' })), link.name).toBe(true)
    }
  })

  it('shares no certificate with the passport states: neither kind of document vouches for the other', () => {
    const states = new Set(certs.map((c) => c.x.fingerprint256))
    expect(licence.filter((c) => states.has(c.x.fingerprint256))).toEqual([])
  })
})
