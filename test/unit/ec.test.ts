import { describe, it, expect } from 'vitest'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { ecVerify, readEcKey } from '../../src/shell/credential/ec.js'

// Chip keys sit on curves the app's built-in crypto does not know (Electron
// ships the NIST curves only), so their signatures are checked in JavaScript.
// These tests run under Node, whose crypto does know the curves, and use it as
// the reference: every key and signature here is made by it.

const message = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
const spki = (k: KeyObject): Uint8Array => new Uint8Array(k.export({ type: 'spki', format: 'der' }))
const plain = (hash: string, key: KeyObject): Uint8Array => new Uint8Array(sign(hash, message, { key, dsaEncoding: 'ieee-p1363' }))

describe('elliptic-curve chip keys', () => {
  for (const curve of ['brainpoolP256r1', 'brainpoolP320r1', 'brainpoolP384r1', 'brainpoolP512r1', 'prime256v1', 'secp384r1', 'secp521r1']) {
    for (const paramEncoding of ['named', 'explicit'] as const) {
      // The NIST curves are only ever named here; a chip that spells one out is not something we have met.
      if (paramEncoding === 'explicit' && !curve.startsWith('brainpool')) continue
      it(`verifies ${curve} (${paramEncoding} parameters) with each hash, and nothing else`, () => {
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: curve, paramEncoding })
        const key = readEcKey(spki(publicKey))!
        expect(key).not.toBeNull()
        for (const hash of ['sha1', 'sha224', 'sha256', 'sha384', 'sha512']) {
          const signature = plain(hash, privateKey)
          expect(ecVerify(key, hash, message, signature), hash).toBe(true)
          expect(ecVerify(key, hash, Uint8Array.from([...message, 9]), signature), `${hash}, another message`).toBe(false)
          expect(ecVerify(key, hash === 'sha256' ? 'sha384' : 'sha256', message, signature), `${hash}, another hash`).toBe(false)
          const bent = Uint8Array.from(signature)
          bent[bent.length - 1]! ^= 1
          expect(ecVerify(key, hash, message, bent), `${hash}, altered`).toBe(false)
        }
        // Another key on the same curve did not make this signature.
        const other = readEcKey(spki(generateKeyPairSync('ec', { namedCurve: curve }).publicKey))!
        expect(ecVerify(other, 'sha256', message, plain('sha256', privateKey))).toBe(false)
      })
    }
  }

  it('is not fooled by malformed signatures', () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'brainpoolP320r1' })
    const key = readEcKey(spki(publicKey))!
    for (const bad of [new Uint8Array(0), new Uint8Array(79), new Uint8Array(80), new Uint8Array(80).fill(0xff), new Uint8Array(81)]) {
      expect(ecVerify(key, 'sha256', message, bad)).toBe(false)
    }
  })

  it('says a key of another kind is not an elliptic-curve key', () => {
    expect(readEcKey(spki(generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey))).toBeNull()
  })

  it('refuses a curve it does not know, named or spelled out', () => {
    expect(() => readEcKey(spki(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey))).toThrow(/does not know/)
    expect(() => readEcKey(spki(generateKeyPairSync('ec', { namedCurve: 'secp256k1', paramEncoding: 'explicit' }).publicKey))).toThrow(/does not know/)
  })

  it('refuses spelled-out parameters that differ from the published curve in any value', () => {
    const der = spki(generateKeyPairSync('ec', { namedCurve: 'brainpoolP320r1', paramEncoding: 'explicit' }).publicKey)
    expect(readEcKey(der)).not.toBeNull()
    // The base point sits just before the order in the parameters: find it by its first bytes (RFC 5639).
    const g = Buffer.from('0443bd7e9afb53d8b8', 'hex')
    const at = Buffer.from(der).indexOf(g)
    expect(at).toBeGreaterThan(0)
    const forged = Uint8Array.from(der)
    forged[at + 5]! ^= 1
    expect(() => readEcKey(forged)).toThrow(/does not know/)
  })
})
