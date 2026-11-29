import { X509Certificate, constants, createHash, createPublicKey, publicDecrypt, timingSafeEqual, verify, type KeyObject } from 'node:crypto'
import { ecVerify, readEcKey, type EcKey } from './ec.js'
import { DerError, children, int, octets, oid, readOne, seq, type DerNode } from './der.js'

// ── Passport verification (ICAO 9303 passive authentication, plus the chip's
//    signature over the author's key) ────────────────────────────────────────
//
// A `passport` letter carries the files read from a passport chip. This module
// answers one question for the trusted header: are these the genuine, unaltered
// data of a passport issued by a state whose signing certificate we hold — and
// did that passport's chip sign THIS letter's author key?
//
// The chain, each link checked here with nothing fetched:
//
//   bundled CSCA certificate ── signs ──▶ document signer certificate (in the SOD)
//   document signer          ── signs ──▶ the SOD's signed attributes
//   signed attributes        ── hash  ──▶ the security object (a list of hashes)
//   security object          ── hash  ──▶ DG1 (the identity data) and DG15 (the chip's key)
//   chip key (DG15)          ── signs ──▶ a challenge derived from the author's address
//
// Pure: bytes in, a verdict out. It parses hostile input, so the shell runs it
// in the credential worker, never in the process that holds keys.

export interface PassportInput {
  /** EF.DG1 as read from the chip (tag 61). */
  dg1: Uint8Array
  /** EF.SOD as read from the chip (tag 77). */
  sod: Uint8Array
  /** EF.DG15, the chip's Active Authentication public key (tag 6F). */
  dg15?: Uint8Array
  /** The chip's Active Authentication response to the author-derived challenge. */
  aaResponse?: Uint8Array
}

export interface TrustAnchor {
  /** What the header calls it, e.g. "Canada CSCA 2017". */
  name: string
  der: Uint8Array
}

export interface PassportFacts {
  documentType: string
  issuingState: string
  nationality: string
  surname: string
  givenNames: string
  documentNumber: string
  /** YYMMDD, as the chip has it. The century is not recorded. */
  dateOfBirth: string
  /** YYMMDD. */
  dateOfExpiry: string
  sex: string
  /** Past its expiry date by this machine's clock. */
  expired: boolean
  /** Which bundled certificate the document signer chains to. */
  anchor: string
  /**
   * Whether the chip signed the author's key.
   *  - `signed`: it did. The author held the physical passport.
   *  - `absent`: the letter carries no chip signature. Anyone holding a copy of
   *     these files could have published them.
   *  - `unsupported`: there is one, of a kind this version cannot check.
   */
  chip: 'signed' | 'absent' | 'unsupported'
}

export type PassportResult =
  | { status: 'verified'; facts: PassportFacts }
  /** The data contradicts itself or a signature fails: not a genuine reading for this author. */
  | { status: 'invalid'; reason: string }
  /** Nothing is wrong that we can see, but we cannot vouch for it (no certificate for this state, an unsupported algorithm). */
  | { status: 'unverifiable'; reason: string }

/** Domain separation for the challenge the chip signs. Shared with the reader app. */
export const BIND_DOMAIN = 'souspli-passport-bind-v1:'

/** The 8-byte Active Authentication challenge that binds a passport to a 20-byte address. */
export function bindChallenge(address: Uint8Array): Uint8Array {
  if (address.length !== 20) throw new Error('address must be 20 bytes')
  return createHash('sha256').update(BIND_DOMAIN, 'ascii').update(address).digest().subarray(0, 8)
}

const HASH_BY_OID: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.4': 'sha224',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512'
}
const RSA_PKCS1_BY_OID: Record<string, string | null> = {
  '1.2.840.113549.1.1.1': null, // rsaEncryption: the hash is the signer's digest algorithm
  '1.2.840.113549.1.1.5': 'sha1',
  '1.2.840.113549.1.1.14': 'sha224',
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512'
}
const ECDSA_BY_OID: Record<string, string> = {
  '1.2.840.10045.4.1': 'sha1',
  '1.2.840.10045.4.3.1': 'sha224',
  '1.2.840.10045.4.3.2': 'sha256',
  '1.2.840.10045.4.3.3': 'sha384',
  '1.2.840.10045.4.3.4': 'sha512'
}
const OID_RSA_PSS = '1.2.840.113549.1.1.10'
const OID_MGF1 = '1.2.840.113549.1.1.8'
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2'
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4'
/** ISO 9796-2 two-byte trailers: the hash identifier that precedes 0xCC. */
const ISO9796_HASH: Record<number, string> = { 0x33: 'sha1', 0x38: 'sha224', 0x34: 'sha256', 0x36: 'sha384', 0x35: 'sha512' }

/** Thrown for "we cannot check this", as opposed to "this is wrong". */
class Unsupported extends Error {}
class Invalid extends Error {}

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && timingSafeEqual(a, b)

function hashName(algorithmIdentifier: DerNode | undefined): string {
  const id = oid(seq(algorithmIdentifier)[0])
  const name = HASH_BY_OID[id]
  if (!name) throw new Unsupported(`hash algorithm ${id}`)
  return name
}

/** Verify `signature` over `data` as the AlgorithmIdentifier `sigAlg` describes. */
function verifySignature(sigAlg: DerNode, digest: string, key: KeyObject, data: Uint8Array, signature: Uint8Array): boolean {
  const parts = seq(sigAlg)
  const id = oid(parts[0])
  if (id === OID_RSA_PSS) {
    // RSASSA-PSS-params: [0] hash, [1] mask generation, [2] salt length. Absent means SHA-1 and 20.
    let hash = 'sha1'
    let mgfHash = 'sha1'
    let saltLength = 20
    for (const p of parts[1] ? seq(parts[1]) : []) {
      const inner = children(p.value)[0]
      if (p.tag === 0xa0) hash = hashName(inner)
      else if (p.tag === 0xa1) {
        const mgf = seq(inner)
        if (oid(mgf[0]) !== OID_MGF1) throw new Unsupported('mask generation function')
        mgfHash = hashName(mgf[1])
      } else if (p.tag === 0xa2) saltLength = int(inner)
    }
    if (mgfHash !== hash) throw new Unsupported('RSA-PSS with a different mask hash')
    return verify(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }, signature)
  }
  if (id in RSA_PKCS1_BY_OID) {
    return verify(RSA_PKCS1_BY_OID[id] ?? digest, data, { key, padding: constants.RSA_PKCS1_PADDING }, signature)
  }
  if (id in ECDSA_BY_OID) return verify(ECDSA_BY_OID[id]!, data, { key, dsaEncoding: 'der' }, signature)
  throw new Unsupported(`signature algorithm ${id}`)
}

interface Sod {
  /** The LDS security object: what is actually signed, through the attributes. */
  eContent: Uint8Array
  certificates: Uint8Array[]
  digest: string
  /** DER of the signed attributes as signed (SET tag), or null when the content is signed directly. */
  signedAttrs: Uint8Array | null
  messageDigest: Uint8Array | null
  sigAlg: DerNode
  signature: Uint8Array
}

function parseSod(sod: Uint8Array): Sod {
  const outer = readOne(sod)
  if (outer.tag !== 0x77) throw new Invalid('EF.SOD does not start with tag 77')
  const contentInfo = seq(readOne(outer.value))
  if (oid(contentInfo[0]) !== OID_SIGNED_DATA) throw new Invalid('EF.SOD is not CMS SignedData')
  const signedData = seq(seq(contentInfo[1], 0xa0)[0])
  // version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  const encap = seq(signedData[2])
  const eContent = octets(seq(encap[1], 0xa0)[0])
  const certSet = signedData.find((n) => n.tag === 0xa0)
  const certificates = certSet ? children(certSet.value).map((c) => c.raw) : []
  const signerInfos = seq(signedData[signedData.length - 1], 0x31)
  if (signerInfos.length !== 1) throw new Unsupported(`${signerInfos.length} signers in EF.SOD`)
  // version, sid, digestAlgorithm, [0] signedAttrs?, signatureAlgorithm, signature
  const si = seq(signerInfos[0])
  const digest = hashName(si[2])
  const hasAttrs = si[3]?.tag === 0xa0
  const sigAlg = si[hasAttrs ? 4 : 3]
  const signature = octets(si[hasAttrs ? 5 : 4])
  if (!sigAlg) throw new Invalid('EF.SOD signer has no signature algorithm')
  let signedAttrs: Uint8Array | null = null
  let messageDigest: Uint8Array | null = null
  if (hasAttrs) {
    // The attributes travel under an implicit [0] tag but are signed as a SET.
    signedAttrs = Uint8Array.from(si[3]!.raw)
    signedAttrs[0] = 0x31
    for (const attr of children(si[3]!.value)) {
      const [type, values] = seq(attr)
      if (oid(type) === OID_MESSAGE_DIGEST) messageDigest = octets(seq(values, 0x31)[0])
    }
    if (!messageDigest) throw new Invalid('EF.SOD signed attributes carry no message digest')
  }
  return { eContent, certificates, digest, signedAttrs, messageDigest, sigAlg, signature }
}

/** The data group hashes the security object lists, and the hash they use. */
function parseSecurityObject(eContent: Uint8Array): { hash: string; groups: Map<number, Uint8Array> } {
  const lds = seq(readOne(eContent))
  const hash = hashName(lds[1])
  const groups = new Map<number, Uint8Array>()
  for (const entry of seq(lds[2])) {
    const [number, value] = seq(entry)
    groups.set(int(number), octets(value))
  }
  return { hash, groups }
}

type Mrz = Omit<PassportFacts, 'expired' | 'anchor' | 'chip'>

function parseDg1(dg1: Uint8Array): Mrz {
  const outer = readOne(dg1)
  if (outer.tag !== 0x61) throw new Invalid('DG1 does not start with tag 61')
  // 5F1F is a two-byte tag, which the generic reader does not take: read it by hand.
  const v = outer.value
  if (v[0] !== 0x5f || v[1] !== 0x1f) throw new Invalid('DG1 holds no MRZ')
  const body = readOne(Uint8Array.from([0x04, ...v.subarray(2)])).value
  const mrz = new TextDecoder('ascii').decode(body)
  if (!/^[A-Z0-9<]+$/.test(mrz)) throw new Invalid('MRZ has characters outside A-Z, 0-9 and <')
  const clean = (s: string): string => s.replace(/<+$/g, '').replace(/</g, ' ').trim()
  const names = (s: string): { surname: string; givenNames: string } => {
    const [surname = '', given = ''] = s.split('<<')
    return { surname: clean(surname), givenNames: clean(given) }
  }
  if (mrz.length === 88) {
    // TD3, the passport booklet: two lines of 44.
    const l2 = mrz.slice(44)
    return {
      documentType: clean(mrz.slice(0, 2)),
      issuingState: clean(mrz.slice(2, 5)),
      ...names(mrz.slice(5, 44)),
      documentNumber: clean(l2.slice(0, 9)),
      nationality: clean(l2.slice(10, 13)),
      dateOfBirth: l2.slice(13, 19),
      sex: clean(l2.slice(20, 21)),
      dateOfExpiry: l2.slice(21, 27)
    }
  }
  if (mrz.length === 90) {
    // TD1, the card: three lines of 30.
    const l2 = mrz.slice(30, 60)
    return {
      documentType: clean(mrz.slice(0, 2)),
      issuingState: clean(mrz.slice(2, 5)),
      documentNumber: clean(mrz.slice(5, 14)),
      dateOfBirth: l2.slice(0, 6),
      sex: clean(l2.slice(7, 8)),
      dateOfExpiry: l2.slice(8, 14),
      nationality: clean(l2.slice(15, 18)),
      ...names(mrz.slice(60))
    }
  }
  throw new Unsupported(`MRZ of ${mrz.length} characters`)
}

/** YYMMDD expiry, read as 20YY, against `nowMs`. The document is valid through its expiry date. */
function isExpired(yymmdd: string, nowMs: number): boolean {
  if (!/^\d{6}$/.test(yymmdd)) return true
  const end = Date.UTC(2000 + Number(yymmdd.slice(0, 2)), Number(yymmdd.slice(2, 4)) - 1, Number(yymmdd.slice(4, 6)) + 1)
  return nowMs >= end
}

/**
 * Active Authentication with an elliptic-curve chip key: plain ECDSA, the bare
 * `r ‖ s`, over the challenge. Which hash the chip uses is stated in a file the
 * letter does not carry (DG14), so each standard one is tried: a signature by
 * this key over this challenge under any of them is the chip's answer.
 */
export function ecChipSigned(key: EcKey, challenge: Uint8Array, response: Uint8Array): boolean {
  return ['sha256', 'sha384', 'sha512', 'sha224', 'sha1'].some((hash) => ecVerify(key, hash, challenge, response))
}

/**
 * Active Authentication with an RSA chip key: ISO 9796-2 scheme 1 with partial
 * message recovery. The opened signature is `6A ‖ M1 ‖ H(M1 ‖ challenge) ‖ trailer`,
 * where M1 is a nonce the chip chose.
 */
export function rsaChipSigned(key: KeyObject, challenge: Uint8Array, response: Uint8Array): boolean {
  let opened: Uint8Array
  try {
    opened = publicDecrypt({ key, padding: constants.RSA_NO_PADDING }, response)
  } catch {
    return false
  }
  const last = opened[opened.length - 1]
  let hash: string | undefined
  let trailer: number
  if (last === 0xbc) {
    hash = 'sha1'
    trailer = 1
  } else if (last === 0xcc) {
    hash = ISO9796_HASH[opened[opened.length - 2]!]
    trailer = 2
  } else return false
  if (!hash || opened[0] !== 0x6a) return false
  const digestLength = createHash(hash).digest().length
  const m1End = opened.length - trailer - digestLength
  if (m1End < 1) return false
  const expected = createHash(hash).update(opened.subarray(1, m1End)).update(challenge).digest()
  return equal(opened.subarray(m1End, m1End + digestLength), expected)
}

/** The files of any chip document that follows the passport's signing scheme. */
export interface ChipDocumentInput {
  /** The data group that holds the identity data (DG1), as read from the chip. */
  dg1: Uint8Array
  /** EF.SOD as read from the chip (tag 77). */
  sod: Uint8Array
  /** The data group that holds the chip's Active Authentication public key (tag 6F). */
  chipKey?: Uint8Array
  /** The chip's Active Authentication response to the author-derived challenge. */
  aaResponse?: Uint8Array
}

/**
 * The checks every chip document shares, whatever its identity data looks like:
 * DG1 is the data the security object lists, a document signer signed that
 * object, a certificate in `anchors` certified the signer, and (when the letter
 * carries one) the chip signed the author's key. `chipGroup` is the number of
 * the data group that holds the chip's key: 15 in a passport, 13 in a driving
 * licence. Returns the anchor's name, or null when none of ours signed it.
 * Throws `Invalid` or `Unsupported`.
 */
function verifyChain(
  input: ChipDocumentInput,
  chipGroup: number,
  anchors: readonly TrustAnchor[],
  authorAddress: Uint8Array | null
): { anchor: string | null; chip: PassportFacts['chip'] } {
  const sod = parseSod(input.sod)
  const lds = parseSecurityObject(sod.eContent)

  // 1. The identity data is the data the security object lists.
  const dg1Hash = lds.groups.get(1)
  if (!dg1Hash) throw new Invalid('the security object lists no hash for DG1')
  if (!equal(createHash(lds.hash).update(input.dg1).digest(), dg1Hash)) throw new Invalid('DG1 does not match the hash in the security object')

  // 2. The security object is what the document signer signed.
  let signed: Uint8Array = sod.eContent
  if (sod.signedAttrs) {
    if (!equal(createHash(sod.digest).update(sod.eContent).digest(), sod.messageDigest!)) {
      throw new Invalid('the security object does not match the signed digest')
    }
    signed = sod.signedAttrs
  }
  if (sod.certificates.length === 0) throw new Unsupported('EF.SOD carries no document signer certificate')
  let signer: X509Certificate | null = null
  for (const der of sod.certificates.slice(0, 4)) {
    let cert: X509Certificate
    try {
      cert = new X509Certificate(der)
    } catch {
      throw new Unsupported('a document signer certificate this version cannot read')
    }
    if (verifySignature(sod.sigAlg, sod.digest, cert.publicKey, signed, sod.signature)) {
      signer = cert
      break
    }
  }
  if (!signer) throw new Invalid('the document signer did not sign this security object')

  // 3. The document signer was certified by a certificate we hold.
  let anchor: string | null = null
  for (const a of anchors) {
    try {
      if (signer.verify(new X509Certificate(a.der).publicKey)) {
        anchor = a.name
        break
      }
    } catch {
      /* an anchor of another key type: not the issuer */
    }
  }
  if (!anchor) return { anchor: null, chip: 'absent' }

  // 4. The chip itself signed the author's key.
  let chip: PassportFacts['chip'] = 'absent'
  if (input.aaResponse) {
    const name = `DG${chipGroup}`
    if (!input.chipKey) throw new Invalid(`a chip signature without the chip key (${name})`)
    if (!authorAddress) throw new Invalid('a chip signature cannot bind to this kind of author key')
    const keyHash = lds.groups.get(chipGroup)
    if (!keyHash || !equal(createHash(lds.hash).update(input.chipKey).digest(), keyHash)) {
      throw new Invalid(`${name} does not match the hash in the security object`)
    }
    const holder = readOne(input.chipKey)
    if (holder.tag !== 0x6f) throw new Invalid(`${name} does not start with tag 6F`)
    const challenge = bindChallenge(authorAddress)
    // An elliptic-curve key first: chips use curves the built-in crypto does not know.
    let ecKey: EcKey | null
    try {
      ecKey = readEcKey(holder.value)
    } catch (e) {
      throw new Unsupported(`a chip key this version cannot read (${(e as Error).message})`)
    }
    let signedIt: boolean
    if (ecKey) signedIt = ecChipSigned(ecKey, challenge, input.aaResponse)
    else {
      let chipKey: KeyObject
      try {
        chipKey = createPublicKey({ key: Buffer.from(holder.value), format: 'der', type: 'spki' })
      } catch {
        throw new Unsupported('a chip key this version cannot read')
      }
      if (chipKey.asymmetricKeyType !== 'rsa') return { anchor, chip: 'unsupported' }
      signedIt = rsaChipSigned(chipKey, challenge, input.aaResponse)
    }
    if (!signedIt) throw new Invalid("the chip's signature is not over this author's key")
    chip = 'signed'
  }
  return { anchor, chip }
}

/** Turns what the checks threw into a verdict. */
function failure(e: unknown): { status: 'invalid' | 'unverifiable'; reason: string } {
  if (e instanceof Unsupported) return { status: 'unverifiable', reason: `unsupported: ${e.message}` }
  if (e instanceof Invalid) return { status: 'invalid', reason: e.message }
  if (e instanceof DerError) return { status: 'invalid', reason: `malformed data: ${e.message}` }
  return { status: 'invalid', reason: 'malformed data' }
}

/**
 * Verify a passport reading. `authorAddress` is the letter's 20-byte author key,
 * or null when the author's scheme has no such address (then no chip signature
 * can bind to it). `nowMs` only decides the `expired` fact.
 */
export function verifyPassport(input: PassportInput, anchors: TrustAnchor[], authorAddress: Uint8Array | null, nowMs: number): PassportResult {
  try {
    const { anchor, chip } = verifyChain({ dg1: input.dg1, sod: input.sod, chipKey: input.dg15, aaResponse: input.aaResponse }, 15, anchors, authorAddress)
    const mrz = parseDg1(input.dg1)
    if (!anchor) return { status: 'unverifiable', reason: `no bundled certificate of ${mrz.issuingState || 'the issuing state'} signed this passport's document signer` }
    return { status: 'verified', facts: { ...mrz, expired: isExpired(mrz.dateOfExpiry, nowMs), anchor, chip } }
  } catch (e) {
    return failure(e)
  }
}

// ── Driving licences (ISO/IEC 18013, the EU licence) ─────────────────────────
//
// A licence chip is signed the way a passport's is, by its own issuer under its
// own certificates, and its chip key sits in DG13. What differs is the identity
// data: tagged fields in place of a machine-readable zone, and no nationality.

export interface LicenceInput {
  /** DG1 as read from the chip (tag 61). */
  dg1: Uint8Array
  sod: Uint8Array
  /** DG13, the chip's Active Authentication public key (tag 6F). */
  dg13?: Uint8Array
  aaResponse?: Uint8Array
}

export interface LicenceFacts {
  /** The state that issued it, as the chip has it: three letters. */
  issuingState: string
  surname: string
  givenNames: string
  /** YYYY-MM-DD. A licence records the century. */
  dateOfBirth: string
  placeOfBirth: string
  dateOfIssue: string
  dateOfExpiry: string
  issuingAuthority: string
  licenceNumber: string
  /** Vehicle categories, e.g. ["AM", "B"]. */
  categories: string[]
  expired: boolean
  anchor: string
  chip: PassportFacts['chip']
}

export type LicenceResult =
  | { status: 'verified'; facts: LicenceFacts }
  | { status: 'invalid'; reason: string }
  | { status: 'unverifiable'; reason: string }

/** One `5F xx` field after another, as the licence's text data is laid out. */
function licenceFields(data: Uint8Array): Map<number, Uint8Array> {
  const fields = new Map<number, Uint8Array>()
  let i = 0
  while (i < data.length) {
    if (data[i] !== 0x5f || i + 3 > data.length) throw new Invalid('licence data is not a list of 5F fields')
    const tag = data[i + 1]!
    const length = data[i + 2]!
    if (length >= 0x80 || i + 3 + length > data.length) throw new Invalid('a licence data field runs past the end')
    fields.set(tag, data.subarray(i + 3, i + 3 + length))
    i += 3 + length
  }
  return fields
}

/** A date held as eight packed digits, day first: `DD MM YY YY`. */
function licenceDate(v: Uint8Array | undefined): string {
  if (!v || v.length !== 4) return ''
  const digits = [...v].map((b) => b.toString(16).padStart(2, '0')).join('')
  if (!/^\d{8}$/.test(digits)) return ''
  return `${digits.slice(4)}-${digits.slice(2, 4)}-${digits.slice(0, 2)}`
}

type LicenceData = Omit<LicenceFacts, 'expired' | 'anchor' | 'chip'>

function parseLicenceDg1(dg1: Uint8Array): LicenceData {
  const outer = readOne(dg1)
  if (outer.tag !== 0x61) throw new Invalid('DG1 does not start with tag 61')
  // Three objects under two-byte tags, which the generic reader does not take:
  // 5F01 a type approval number, 5F02 the text data, 7F63 the vehicle categories.
  const v = outer.value
  const parts = new Map<number, Uint8Array>()
  let i = 0
  while (i < v.length) {
    if ((v[i] !== 0x5f && v[i] !== 0x7f) || i + 3 > v.length) throw new Invalid('DG1 is not a driving licence data group')
    const tag = (v[i]! << 8) | v[i + 1]!
    // DER length: one byte, or 81/82 and then one or two bytes.
    let at = i + 2
    let length = v[at++]!
    if (length === 0x81) length = v[at++] ?? Infinity
    else if (length === 0x82) {
      length = ((v[at] ?? Infinity) << 8) | (v[at + 1] ?? 0)
      at += 2
    } else if (length >= 0x80) throw new Invalid('a DG1 length this version cannot read')
    if (!(at + length <= v.length)) throw new Invalid('a DG1 object runs past the end')
    parts.set(tag, v.subarray(at, at + length))
    i = at + length
  }
  const text = parts.get(0x5f02)
  if (!text) throw new Invalid('DG1 holds no licence text data')
  const f = licenceFields(text)
  // Latin-1 is what the standard gives for these fields.
  const str = (tag: number): string => new TextDecoder('latin1').decode(f.get(tag) ?? new Uint8Array()).trim()
  const categories: string[] = []
  const cats = parts.get(0x7f63)
  if (cats) {
    for (const node of children(cats)) {
      if (node.tag !== 0x87) continue
      // "B;<issued>;<expires>;…": the category code is what comes before the first semicolon.
      const end = node.value.indexOf(0x3b)
      const code = new TextDecoder('latin1').decode(node.value.subarray(0, end < 0 ? node.value.length : end)).trim()
      if (/^[A-Z0-9]{1,4}$/.test(code)) categories.push(code)
    }
  }
  const data: LicenceData = {
    issuingState: str(0x03),
    surname: str(0x04),
    givenNames: str(0x05),
    dateOfBirth: licenceDate(f.get(0x06)),
    placeOfBirth: str(0x07),
    dateOfIssue: licenceDate(f.get(0x0a)),
    dateOfExpiry: licenceDate(f.get(0x0b)),
    issuingAuthority: str(0x0c),
    licenceNumber: str(0x0e),
    categories
  }
  if (!/^[A-Z]{1,3}$/.test(data.issuingState) || !data.surname || !data.dateOfExpiry) throw new Invalid('DG1 lacks the issuing state, the surname or the expiry date')
  return data
}

/** Verify a driving licence reading. The arguments are as for `verifyPassport`; `anchors` are licence issuers' certificates. */
export function verifyLicence(input: LicenceInput, anchors: readonly TrustAnchor[], authorAddress: Uint8Array | null, nowMs: number): LicenceResult {
  try {
    const { anchor, chip } = verifyChain({ dg1: input.dg1, sod: input.sod, chipKey: input.dg13, aaResponse: input.aaResponse }, 13, anchors, authorAddress)
    const data = parseLicenceDg1(input.dg1)
    if (!anchor) return { status: 'unverifiable', reason: `no bundled certificate of ${data.issuingState}'s licence issuer signed this licence's document signer` }
    const [y, m, d] = data.dateOfExpiry.split('-').map(Number) as [number, number, number]
    return { status: 'verified', facts: { ...data, expired: nowMs >= Date.UTC(y, m - 1, d + 1), anchor, chip } }
  } catch (e) {
    return failure(e)
  }
}
