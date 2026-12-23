import { describe, expect, it } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { adminAuthError, parseAdmin, sha256Hex, contentBytes, deletionTargets, DELETION_KIND, eventId, keySet, matches, parseFilter, policyError, rateLimited, shapeError, verifyEvent, THING_KIND, type NostrEvent, type Policy } from '../src/nostr'

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))
const priv = schnorr.utils.randomSecretKey()
const H = 'ab'.repeat(32)
const NOW = 1_800_000_000

const policy: Policy = { maxContentBytes: 100, maxProofContentBytes: 300, blockedPubkeys: new Set(), trustedPubkeys: new Set(), maxFutureSeconds: 3600 }

function sign(partial: Partial<NostrEvent> = {}): NostrEvent {
  const base = {
    pubkey: hex(schnorr.getPublicKey(priv)),
    created_at: NOW,
    kind: THING_KIND,
    tags: [['t', 'thing'], ['x', H], ['thing-type', 'comment']],
    content: 'AAAA',
    ...partial
  }
  const id = eventId(base)
  return { ...base, id, sig: hex(schnorr.sign(unhex(id), priv)) }
}

describe('what counts as a genuine event', () => {
  it('accepts exactly what the app produces', () => {
    const ev = sign()
    expect(shapeError(ev)).toBeNull()
    expect(policyError(ev, policy, NOW)).toBeNull()
    expect(verifyEvent(ev)).toBe(true)
  })

  it('accepts the sealed-letter event the app posts: a one-time key, three tags, nothing else', () => {
    const oneTime = schnorr.utils.randomSecretKey()
    const base = {
      pubkey: hex(schnorr.getPublicKey(oneTime)),
      created_at: NOW,
      kind: THING_KIND,
      tags: [['t', 'thing'], ['x', 'cd'.repeat(32)], ['thing-type', 'sealed']],
      content: 'AAAA'
    }
    const id = eventId(base)
    const ev = { ...base, id, sig: hex(schnorr.sign(unhex(id), oneTime)) }
    expect(shapeError(ev)).toBeNull()
    expect(policyError(ev, policy, NOW)).toBeNull()
    expect(verifyEvent(ev)).toBe(true)
  })

  it('refuses an id that is not the hash, and a signature by another key', () => {
    const ev = sign()
    expect(verifyEvent({ ...ev, content: 'BBBB' })).toBe(false) // id no longer the hash
    const other = schnorr.utils.randomSecretKey()
    expect(verifyEvent({ ...ev, sig: hex(schnorr.sign(unhex(ev.id), other)) })).toBe(false)
  })

  it('refuses malformed shapes before doing any crypto', () => {
    expect(shapeError(null)).toMatch(/not an object/)
    expect(shapeError({ ...sign(), id: 'nope' })).toMatch(/bad id/)
    expect(shapeError({ ...sign(), created_at: 1.5 })).toMatch(/created_at/)
    expect(shapeError({ ...sign(), tags: [['t', 7]] })).toMatch(/tag value/)
    expect(shapeError({ ...sign(), tags: Array.from({ length: 17 }, () => ['t', 'thing']) })).toMatch(/bad tags/)
  })
})

describe('what this relay takes', () => {
  it('only Souspli letters', () => {
    expect(policyError(sign({ kind: 1 }), policy, NOW)).toMatch(/kind 3400\) only/)
  })
  it('bounded content, with the way out named', () => {
    expect(policyError(sign({ content: 'A'.repeat(101) }), policy, NOW)).toMatch(/post a pointer/)
  })
  it('a pointer instead of a bundle is fine; neither is not', () => {
    const tags = [['t', 'thing'], ['x', H]]
    expect(policyError(sign({ content: '', tags: [...tags, ['thing-fetch', 'magnet:?xt=urn:btih:' + 'c'.repeat(40)]] }), policy, NOW)).toBeNull()
    expect(policyError(sign({ content: '', tags }), policy, NOW)).toMatch(/no bundle and no/)
  })
  it('needs the topic and the letter hash', () => {
    expect(policyError(sign({ tags: [['x', H]] }), policy, NOW)).toMatch(/\["t","thing"\]/)
    expect(policyError(sign({ tags: [['t', 'thing'], ['x', 'short']] }), policy, NOW)).toMatch(/envelope hash/)
  })
  it('not from the future -- a far-future date would deafen clients that follow a cursor', () => {
    expect(policyError(sign({ created_at: NOW + 3601 }), policy, NOW)).toMatch(/future/)
    expect(policyError(sign({ created_at: NOW + 3000 }), policy, NOW)).toBeNull()
  })
  it('not from a key the operator has blocked', () => {
    const ev = sign()
    expect(policyError(ev, { ...policy, blockedPubkeys: new Set([ev.pubkey]) }, NOW)).toMatch(/may not post/)
  })
  it('a trusted key skips the hourly limits and nothing else', () => {
    const ev = sign()
    expect(rateLimited(ev, policy)).toBe(true)
    const trusting = { ...policy, trustedPubkeys: keySet(` ${ev.pubkey.toUpperCase()} , ff `) }
    expect(rateLimited(ev, trusting)).toBe(false)
    expect(rateLimited({ ...ev, pubkey: 'ab'.repeat(32) }, trusting)).toBe(true) // a different key still is
    // still bound by everything else
    expect(policyError(sign({ content: 'x'.repeat(101) }), trusting, NOW)).toMatch(/content over/)
    // and blocking wins over trust
    expect(rateLimited(ev, { ...trusting, blockedPubkeys: new Set([ev.pubkey]) })).toBe(true)
    expect(keySet(undefined).size).toBe(0)
  })
})

describe('filters', () => {
  it('matches the subscription the app actually sends', () => {
    const f = parseFilter({ kinds: [3400], since: NOW - 10, '#t': ['thing'] })!
    expect(matches(sign(), f)).toBe(true)
    expect(matches(sign({ created_at: NOW - 11 }), f)).toBe(false)
    expect(matches(sign({ tags: [['t', 'other'], ['x', H]] }), f)).toBe(false)
  })
  it('by letter hash, author, id and until', () => {
    const ev = sign()
    expect(matches(ev, parseFilter({ '#x': [H] })!)).toBe(true)
    expect(matches(ev, parseFilter({ '#x': ['cd'.repeat(32)] })!)).toBe(false)
    expect(matches(ev, parseFilter({ authors: [ev.pubkey], ids: [ev.id], until: NOW })!)).toBe(true)
    expect(matches(ev, parseFilter({ until: NOW - 1 })!)).toBe(false)
  })
  it('ignores what it does not understand, and bounds what it does', () => {
    const f = parseFilter({ '#thing-group': ['x'], search: 'gold', kinds: Array.from({ length: 500 }, (_, i) => i) })!
    expect(f.tags).toEqual({}) // multi-letter tags are not filterable in NIP-01
    expect(f.kinds!.length).toBe(64)
    expect(parseFilter('nope')).toBeNull()
  })
})

describe('the allowance for proof letters', () => {
  const proof = (type: string, size: number): NostrEvent => sign({ tags: [['t', 'thing'], ['x', H], ['thing-type', type]], content: 'x'.repeat(size) })

  it('lets a passport proof or a ballot vote carry more than anything else may', () => {
    expect(policyError(proof('passport-proof', 300), policy, NOW)).toBeNull()
    expect(policyError(proof('ballot-vote', 300), policy, NOW)).toBeNull()
    expect(policyError(proof('passport-proof', 301), policy, NOW)).toMatch(/content over 300 bytes/)
  })

  it('gives no other type the room, whatever else the event says', () => {
    expect(policyError(proof('comment', 101), policy, NOW)).toMatch(/content over 100 bytes/)
    expect(policyError(proof('sealed', 101), policy, NOW)).toMatch(/content over 100 bytes/)
    // Only the first thing-type tag is the event's type.
    const two = sign({ tags: [['t', 'thing'], ['x', H], ['thing-type', 'comment'], ['thing-type', 'passport-proof']], content: 'x'.repeat(101) })
    expect(policyError(two, policy, NOW)).toMatch(/content over 100 bytes/)
  })

  it('never lowers the ordinary limit for proofs when the operator sets it smaller', () => {
    expect(policyError(proof('ballot-vote', 100), { ...policy, maxProofContentBytes: 10 }, NOW)).toBeNull()
  })

  it('reads both limits from the deployment, with the defaults when one is not set', () => {
    expect(contentBytes({ MAX_CONTENT_BYTES: '100', MAX_PROOF_CONTENT_BYTES: '300' })).toEqual({ maxContentBytes: 100, maxProofContentBytes: 300 })
    expect(contentBytes({})).toEqual({ maxContentBytes: 45056, maxProofContentBytes: 225280 })
    // What the description reports is what is enforced: never under the ordinary limit.
    expect(contentBytes({ MAX_CONTENT_BYTES: '100', MAX_PROOF_CONTENT_BYTES: '10' })).toEqual({ maxContentBytes: 100, maxProofContentBytes: 100 })
  })
})

describe('deletion requests', () => {
  const del = (tags: string[][], extra: Partial<NostrEvent> = {}): NostrEvent => sign({ kind: DELETION_KIND, tags, content: '', ...extra })

  it('names the events to take down in e tags, and nothing else counts', () => {
    expect(deletionTargets(del([['e', H], ['x', 'ab'.repeat(32)], ['e', 'cd'.repeat(32)]]), policy, NOW)).toEqual([H, 'cd'.repeat(32)])
  })

  it('refuses one that names nothing, names something that is not an id, or carries a text', () => {
    expect(deletionTargets(del([['t', 'thing']]), policy, NOW)).toMatch(/names events/)
    expect(deletionTargets(del([['e', 'nope']]), policy, NOW)).toMatch(/bad event id/)
    expect(deletionTargets(del([['e', H]], { content: 'x'.repeat(201) }), policy, NOW)).toMatch(/no content/)
    expect(deletionTargets(del([['e', H]], { created_at: NOW + 7200 }), policy, NOW)).toMatch(/future/)
  })

  it('is still not a kind the relay stores', () => {
    expect(policyError(del([['e', H]]), policy, NOW)).toMatch(/kind 3400\) only/)
  })
})

describe("the operator's commands", () => {
  const URL_ = 'https://relay.example/'
  const body = new TextEncoder().encode('{"method":"banletter","params":["' + H + '"]}')
  const me = new Set([hex(schnorr.getPublicKey(priv))])
  const auth = (partial: Partial<NostrEvent> = {}): string =>
    'Nostr ' + btoa(JSON.stringify(sign({ kind: 27235, content: '', tags: [['u', URL_], ['method', 'POST'], ['payload', sha256Hex(body)]], ...partial })))

  it('takes a request signed a moment ago by an operator key, for this address and this body', () => {
    expect(adminAuthError(auth(), URL_, body, me, NOW + 5)).toBeNull()
    // The same address written another way.
    expect(adminAuthError(auth(), 'https://relay.example', body, me, NOW)).toBeNull()
  })

  it('takes nothing when the deployment names no operator', () => {
    expect(adminAuthError(auth(), URL_, body, new Set(), NOW)).toMatch(/no operator key/)
  })

  it('refuses any other key, a stale signature, and a signature for something else', () => {
    expect(adminAuthError(auth(), URL_, body, new Set([H]), NOW)).toMatch(/not an operator key/)
    expect(adminAuthError(auth(), URL_, body, me, NOW + 61)).toMatch(/too old/)
    expect(adminAuthError(auth(), URL_, body, me, NOW - 61)).toMatch(/too old/)
    expect(adminAuthError(auth(), 'https://other.example/', body, me, NOW)).toMatch(/another address/)
    expect(adminAuthError(auth(), URL_, new TextEncoder().encode('{"method":"banpubkey"}'), me, NOW)).toMatch(/another request/)
    expect(adminAuthError(auth({ kind: THING_KIND }), URL_, body, me, NOW)).toMatch(/not kind/)
    expect(adminAuthError(auth({ tags: [['u', URL_], ['method', 'GET'], ['payload', sha256Hex(body)]] }), URL_, body, me, NOW)).toMatch(/another method/)
    expect(adminAuthError(auth({ tags: [['u', URL_], ['method', 'POST']] }), URL_, body, me, NOW)).toMatch(/another request/)
  })

  it('refuses a forged signature, and a header that is not one', () => {
    const ev = JSON.parse(atob(auth().slice(6))) as NostrEvent
    const forged = 'Nostr ' + btoa(JSON.stringify({ ...ev, sig: '00'.repeat(64) }))
    expect(adminAuthError(forged, URL_, body, me, NOW)).toMatch(/not signed/)
    for (const h of [null, '', 'Bearer x', 'Nostr !!!', 'Nostr ' + btoa('not json'), 'Nostr ' + btoa('{}')]) expect(adminAuthError(h, URL_, body, me, NOW)).not.toBeNull()
  })

  it('reads a method it knows and a 64-hex target, and nothing else', () => {
    expect(parseAdmin('{"method":"banletter","params":["' + H.toUpperCase() + '"]}')).toEqual({ method: 'banletter', target: H })
    expect(parseAdmin('{"method":"listbannedpubkeys"}')).toEqual({ method: 'listbannedpubkeys', target: '' })
    expect(parseAdmin('{"method":"banpubkey","params":["nope"]}')).toMatch(/64 hex/)
    expect(parseAdmin('{"method":"banpubkey"}')).toMatch(/64 hex/)
    expect(parseAdmin('{"method":"changerelayname","params":["x"]}')).toMatch(/unknown method/)
    expect(parseAdmin('null')).toMatch(/unknown method/)
    expect(parseAdmin('{')).toMatch(/not JSON/)
  })
})
