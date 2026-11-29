import { createHash } from 'node:crypto'
import { ecdsa, weierstrass } from '@noble/curves/abstract/weierstrass.js'
import { p256, p384, p521 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { children, int as derInt, octets, oid, readOne, seq, type DerNode } from './der.js'

// ── Elliptic-curve chip keys ─────────────────────────────────────────────────
//
// A chip's Active Authentication key is often on a brainpool curve (Dutch
// passports and driving licences use brainpoolP320r1). The app's built-in
// crypto knows only the NIST curves, so these signatures are checked here, in
// JavaScript, with the curve library the app already uses for its own keys.
//
// Only named, published curves are accepted. A chip key may spell its curve out
// as explicit parameters; those are matched against the table below, value for
// value, and anything else is "a key this version cannot read", never a curve
// taken on the key's own word.

interface CurveParams {
  name: string
  oid: string
  p: bigint
  a: bigint
  b: bigint
  Gx: bigint
  Gy: bigint
  n: bigint
}

/** RFC 5639. The values are OpenSSL's, printed by `openssl ecparam -param_enc explicit`. */
const BRAINPOOL: readonly CurveParams[] = [
  {
    name: 'brainpoolP256r1',
    oid: '1.3.36.3.3.2.8.1.1.7',
    p: 0xa9fb57dba1eea9bc3e660a909d838d726e3bf623d52620282013481d1f6e5377n,
    a: 0x7d5a0975fc2c3057eef67530417affe7fb8055c126dc5c6ce94a4b44f330b5d9n,
    b: 0x26dc5c6ce94a4b44f330b5d9bbd77cbf958416295cf7e1ce6bccdc18ff8c07b6n,
    Gx: 0x8bd2aeb9cb7e57cb2c4b482ffc81b7afb9de27e1e3bd23c23a4453bd9ace3262n,
    Gy: 0x547ef835c3dac4fd97f8461a14611dc9c27745132ded8e545c1d54c72f046997n,
    n: 0xa9fb57dba1eea9bc3e660a909d838d718c397aa3b561a6f7901e0e82974856a7n
  },
  {
    name: 'brainpoolP320r1',
    oid: '1.3.36.3.3.2.8.1.1.9',
    p: 0xd35e472036bc4fb7e13c785ed201e065f98fcfa6f6f40def4f92b9ec7893ec28fcd412b1f1b32e27n,
    a: 0x3ee30b568fbab0f883ccebd46d3f3bb8a2a73513f5eb79da66190eb085ffa9f492f375a97d860eb4n,
    b: 0x520883949dfdbc42d3ad198640688a6fe13f41349554b49acc31dccd884539816f5eb4ac8fb1f1a6n,
    Gx: 0x43bd7e9afb53d8b85289bcc48ee5bfe6f20137d10a087eb6e7871e2a10a599c710af8d0d39e20611n,
    Gy: 0x14fdd05545ec1cc8ab4093247f77275e0743ffed117182eaa9c77877aaac6ac7d35245d1692e8ee1n,
    n: 0xd35e472036bc4fb7e13c785ed201e065f98fcfa5b68f12a32d482ec7ee8658e98691555b44c59311n
  },
  {
    name: 'brainpoolP384r1',
    oid: '1.3.36.3.3.2.8.1.1.11',
    p: 0x8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b412b1da197fb71123acd3a729901d1a71874700133107ec53n,
    a: 0x7bc382c63d8c150c3c72080ace05afa0c2bea28e4fb22787139165efba91f90f8aa5814a503ad4eb04a8c7dd22ce2826n,
    b: 0x04a8c7dd22ce28268b39b55416f0447c2fb77de107dcd2a62e880ea53eeb62d57cb4390295dbc9943ab78696fa504c11n,
    Gx: 0x1d1c64f068cf45ffa2a63a81b7c13f6b8847a3e77ef14fe3db7fcafe0cbd10e8e826e03436d646aaef87b2e247d4af1en,
    Gy: 0x8abe1d7520f9c2a45cb1eb8e95cfd55262b70b29feec5864e19c054ff99129280e4646217791811142820341263c5315n,
    n: 0x8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b31f166e6cac0425a7cf3ab6af6b7fc3103b883202e9046565n
  },
  {
    name: 'brainpoolP512r1',
    oid: '1.3.36.3.3.2.8.1.1.13',
    p: 0xaadd9db8dbe9c48b3fd4e6ae33c9fc07cb308db3b3c9d20ed6639cca703308717d4d9b009bc66842aecda12ae6a380e62881ff2f2d82c68528aa6056583a48f3n,
    a: 0x7830a3318b603b89e2327145ac234cc594cbdd8d3df91610a83441caea9863bc2ded5d5aa8253aa10a2ef1c98b9ac8b57f1117a72bf2c7b9e7c1ac4d77fc94can,
    b: 0x3df91610a83441caea9863bc2ded5d5aa8253aa10a2ef1c98b9ac8b57f1117a72bf2c7b9e7c1ac4d77fc94cadc083e67984050b75ebae5dd2809bd638016f723n,
    Gx: 0x81aee4bdd82ed9645a21322e9c4c6a9385ed9f70b5d916c1b43b62eef4d0098eff3b1f78e2d0d48d50d1687b93b97d5f7c6d5047406a5e688b352209bcb9f822n,
    Gy: 0x7dde385d566332ecc0eabfa9cf7822fdf209f70024a57b1aa000c55b881f8111b2dcde494a5f485e5bca4bd88a2763aed1ca2b2fa8f0540678cd1e0f3ad80892n,
    n: 0xaadd9db8dbe9c48b3fd4e6ae33c9fc07cb308db3b3c9d20ed6639cca70330870553e5c414ca92619418661197fac10471db1d381085ddaddb58796829ca90069n
  }
]

type Verifier = (signature: Uint8Array, digest: Uint8Array, publicKey: Uint8Array) => boolean

/** A curve's ECDSA check over an already-hashed message, taking the bare `r ‖ s`. */
function verifier(curve: { verify: (s: Uint8Array, m: Uint8Array, k: Uint8Array, o: { prehash: boolean; lowS: boolean }) => boolean }): Verifier {
  return (signature, digest, publicKey) => curve.verify(signature, digest, publicKey, { prehash: false, lowS: false })
}

const NIST: readonly { name: string; oid: string; p: bigint; bytes: number; verify: Verifier }[] = [
  { name: 'P-256', oid: '1.2.840.10045.3.1.7', p: p256.Point.Fp.ORDER, bytes: 32, verify: verifier(p256) },
  { name: 'P-384', oid: '1.3.132.0.34', p: p384.Point.Fp.ORDER, bytes: 48, verify: verifier(p384) },
  { name: 'P-521', oid: '1.3.132.0.35', p: p521.Point.Fp.ORDER, bytes: 66, verify: verifier(p521) }
]

const built = new Map<string, Verifier>()
function brainpool(c: CurveParams): Verifier {
  let v = built.get(c.name)
  if (!v) {
    // The hash given here is only the default for messages hashed by the library; ours arrive hashed.
    v = verifier(ecdsa(weierstrass({ p: c.p, n: c.n, h: 1n, a: c.a, b: c.b, Gx: c.Gx, Gy: c.Gy }), sha256))
    built.set(c.name, v)
  }
  return v
}

/** An elliptic-curve public key on a curve this module knows. */
export interface EcKey {
  curve: string
  /** Length of one coordinate, and of each half of a signature. */
  bytes: number
  /** The point, uncompressed: `04 ‖ x ‖ y`. */
  point: Uint8Array
  verify: Verifier
}

const OID_EC_PUBLIC_KEY = '1.2.840.10045.2.1'
const big = (b: Uint8Array): bigint => (b.length === 0 ? 0n : BigInt(`0x${Buffer.from(b).toString('hex')}`))

/**
 * Reads a SubjectPublicKeyInfo. Returns the key when it is an elliptic-curve
 * key on a known curve, null when it is some other kind of key (RSA), and
 * throws when it is an elliptic-curve key this module cannot use.
 */
export function readEcKey(spki: Uint8Array): EcKey | null {
  const [algorithm, keyBits] = seq(readOne(spki))
  const [type, params] = seq(algorithm)
  if (oid(type) !== OID_EC_PUBLIC_KEY) return null
  if (!params || !keyBits || keyBits.tag !== 0x03 || keyBits.value[0] !== 0) throw new Error('malformed elliptic-curve key')
  const point = keyBits.value.subarray(1)
  let found: { name: string; bytes: number; verify: Verifier } | undefined
  if (params.tag === 0x06) {
    const id = oid(params)
    const b = BRAINPOOL.find((c) => c.oid === id)
    found = b ? { name: b.name, bytes: (b.p.toString(16).length + 1) >> 1, verify: brainpool(b) } : NIST.find((c) => c.oid === id)
  } else if (params.tag === 0x30) {
    found = explicitCurve(params)
  }
  if (!found) throw new Error('an elliptic curve this version does not know')
  if (point.length !== 1 + 2 * found.bytes || point[0] !== 0x04) throw new Error('an elliptic-curve point that is not in uncompressed form')
  return { curve: found.name, bytes: found.bytes, point, verify: found.verify }
}

/** `ECParameters` spelled out: accepted only when every value is a known curve's. */
function explicitCurve(params: DerNode): { name: string; bytes: number; verify: Verifier } | undefined {
  // version, fieldID { prime-field, p }, curve { a, b, seed? }, base, order, cofactor?
  const [, field, curve, base, order, cofactor] = children(params.value)
  if (!field || !curve || !base || !order) return undefined
  const p = big(seq(field)[1]!.value)
  const [a, b] = seq(curve)
  const g = octets(base)
  const n = big(order.value)
  if (cofactor && derInt(cofactor) !== 1) return undefined
  const known = BRAINPOOL.find((c) => c.p === p)
  if (!known) return undefined
  const bytes = (known.p.toString(16).length + 1) >> 1
  const same =
    big(octets(a!)) === known.a &&
    big(octets(b!)) === known.b &&
    n === known.n &&
    g.length === 1 + 2 * bytes &&
    g[0] === 0x04 &&
    big(g.subarray(1, 1 + bytes)) === known.Gx &&
    big(g.subarray(1 + bytes)) === known.Gy
  return same ? { name: known.name, bytes, verify: brainpool(known) } : undefined
}

/**
 * Whether `signature` (the bare `r ‖ s` a chip answers with) is this key's
 * ECDSA signature over `message` under `hash`. False for anything malformed.
 */
export function ecVerify(key: EcKey, hash: string, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 2 * key.bytes) return false
  try {
    return key.verify(signature, new Uint8Array(createHash(hash).update(message).digest()), key.point)
  } catch {
    return false
  }
}
