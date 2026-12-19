// The part of a relay that is pure: what an event is, whether it is genuine,
// whether it is one we take, and whether it matches a filter. No sockets, no
// storage, no Workers APIs -- so it is unit-tested directly, and so a reader can
// check the policy without reading the plumbing.
//
// This is deliberately a SMALL relay. It carries one kind of event -- a Souspli
// letter (kind 3400) -- and implements the slice of NIP-01 that needs:
// EVENT / REQ / CLOSE in, EVENT / EOSE / OK / NOTICE out.
import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'

export const THING_KIND = 3400

export interface NostrEvent {
  id: string
  pubkey: string
  created_at: number
  kind: number
  tags: string[][]
  content: string
  sig: string
}

export interface Policy {
  maxContentBytes: number
  /** The allowance for an event that says it carries proofs (PROOF_TYPES). */
  maxProofContentBytes: number
  blockedPubkeys: ReadonlySet<string>
  /** Keys the operator vouches for (a publishing bot): exempt from the hourly
   *  rate limits, and not counted against the address they post from. */
  trustedPubkeys: ReadonlySet<string>
  /** Seconds a created_at may lie in the future. Clients clamp cursors on it. */
  maxFutureSeconds: number
}

const HEX64 = /^[0-9a-f]{64}$/

/** Letter types that carry zero-knowledge proofs and so get the larger
 *  allowance: a set of passport proofs is about 120 KB, and the two letters
 *  that hold one cannot travel as pointers without undoing their point (a vote
 *  must not lead back to its voter; a pointer is served from an address).
 *
 *  The relay takes the event's word for its type, as it does for everything
 *  else about the bundle: it does not look inside. What that costs is bounded
 *  by the hourly limits, and a reader's app drops a bundle whose letter is not
 *  of the type the event claimed. */
export const PROOF_TYPES: ReadonlySet<string> = new Set(['passport-proof', 'ballot-vote'])

/** The two content limits as the deployment sets them. The relay enforces
 *  these and its description (NIP-11) reports them, so both read them here. */
export function contentBytes(env: { MAX_CONTENT_BYTES?: string; MAX_PROOF_CONTENT_BYTES?: string }): Pick<Policy, 'maxContentBytes' | 'maxProofContentBytes'> {
  const maxContentBytes = Number(env.MAX_CONTENT_BYTES) || 45056
  // Never less than the ordinary limit: the allowance only ever adds room.
  return { maxContentBytes, maxProofContentBytes: Math.max(maxContentBytes, Number(env.MAX_PROOF_CONTENT_BYTES) || 225280) }
}

/** The most `content` this event may carry. */
export function contentLimit(ev: NostrEvent, policy: Policy): number {
  return PROOF_TYPES.has(firstTag(ev, 'thing-type') ?? '') ? Math.max(policy.maxContentBytes, policy.maxProofContentBytes) : policy.maxContentBytes
}
const HEX128 = /^[0-9a-f]{128}$/
const MAX_TAGS = 16
const MAX_TAG_VALUE = 2048 // a magnet link is the longest honest tag

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))

/** NIP-01: the id is the sha256 of this positional array, serialized compactly. */
export function eventId(ev: Pick<NostrEvent, 'pubkey' | 'created_at' | 'kind' | 'tags' | 'content'>): string {
  return hex(sha256(new TextEncoder().encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))))
}

export const firstTag = (ev: NostrEvent, name: string): string | null => {
  for (const t of ev.tags) if (t[0] === name && typeof t[1] === 'string') return t[1]
  return null
}

/** Shape only -- cheap, and run before any hashing or signature work, so junk
 *  costs the relay as little as possible. */
export function shapeError(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid: not an object'
  const e = raw as Record<string, unknown>
  if (typeof e.id !== 'string' || !HEX64.test(e.id)) return 'invalid: bad id'
  if (typeof e.pubkey !== 'string' || !HEX64.test(e.pubkey)) return 'invalid: bad pubkey'
  if (typeof e.sig !== 'string' || !HEX128.test(e.sig)) return 'invalid: bad sig'
  if (typeof e.created_at !== 'number' || !Number.isSafeInteger(e.created_at) || e.created_at < 0) return 'invalid: bad created_at'
  if (typeof e.kind !== 'number' || !Number.isSafeInteger(e.kind)) return 'invalid: bad kind'
  if (typeof e.content !== 'string') return 'invalid: bad content'
  if (!Array.isArray(e.tags) || e.tags.length > MAX_TAGS) return 'invalid: bad tags'
  for (const t of e.tags) {
    if (!Array.isArray(t) || t.length === 0 || t.length > 4) return 'invalid: bad tag'
    for (const v of t) if (typeof v !== 'string' || v.length > MAX_TAG_VALUE) return 'invalid: bad tag value'
  }
  return null
}

/** What this relay takes. Returns the NIP-20-style reason to refuse, or null.
 *
 *  It does NOT look inside the bundle. Whether the letter in `content` is any
 *  good is the reader's admission gate's business, and a relay that claimed to
 *  have checked would be inviting clients to trust it. It adds reach, never
 *  authority. What it does bound is what it costs to be offered junk. */
/** Whether the hourly limits apply to this event. Everything else — shape,
 *  kind, size, signature, blocking — applies to a trusted key exactly as to
 *  anyone. A blocked key is never exempt. */
export function rateLimited(ev: NostrEvent, policy: Policy): boolean {
  return policy.blockedPubkeys.has(ev.pubkey) || !policy.trustedPubkeys.has(ev.pubkey)
}

/** A comma-separated list of hex keys, as the operator types it into a var. */
export function keySet(list: string | undefined): Set<string> {
  return new Set((list ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
}

/** NIP-09: a key asking for events it posted to be taken down. */
export const DELETION_KIND = 5

/** The event ids a deletion names, or why it is not one this relay will act on.
 *
 *  Only `e` tags count. Whether each event is the asker's to delete is decided
 *  where the events are (the relay deletes by id AND key), not here. */
export function deletionTargets(ev: NostrEvent, policy: Policy, nowSeconds: number): string[] | string {
  if (policy.blockedPubkeys.has(ev.pubkey)) return 'blocked: this key may not post here'
  if (ev.created_at > nowSeconds + policy.maxFutureSeconds) return 'invalid: created_at is in the future'
  if (ev.content.length > 200) return 'invalid: a deletion carries no content here'
  const ids = ev.tags.filter((t) => t[0] === 'e').map((t) => t[1] ?? '')
  if (ids.length === 0) return 'invalid: a deletion names events in ["e",<id>] tags'
  if (!ids.every((id) => HEX64.test(id))) return 'invalid: bad event id in an "e" tag'
  return ids
}

export function policyError(ev: NostrEvent, policy: Policy, nowSeconds: number): string | null {
  if (ev.kind !== THING_KIND) return `blocked: this relay carries Souspli letters (kind ${THING_KIND}) only`
  if (policy.blockedPubkeys.has(ev.pubkey)) return 'blocked: this key may not post here'
  const limit = contentLimit(ev, policy)
  if (ev.content.length > limit) return `invalid: content over ${limit} bytes — post a pointer instead`
  if (ev.created_at > nowSeconds + policy.maxFutureSeconds) return 'invalid: created_at is in the future'
  if (firstTag(ev, 't') !== 'thing') return 'invalid: missing ["t","thing"]'
  const x = firstTag(ev, 'x')
  if (!x || !HEX64.test(x)) return 'invalid: missing ["x",<envelope hash>]'
  // Inline, or a pointer -- never neither: an event that carries nothing and
  // points nowhere is only noise in everyone's subscription.
  if (ev.content === '' && !firstTag(ev, 'thing-fetch')) return 'invalid: no bundle and no thing-fetch pointer'
  return null
}

/** The expensive part, last: the id really is the hash, and the key really signed it. */
export function verifyEvent(ev: NostrEvent): boolean {
  if (eventId(ev) !== ev.id) return false
  try {
    return schnorr.verify(unhex(ev.sig), unhex(ev.id), unhex(ev.pubkey))
  } catch {
    return false
  }
}

// ── Filters ──────────────────────────────────────────────────────────────────

export interface Filter {
  ids?: string[]
  authors?: string[]
  kinds?: number[]
  since?: number
  until?: number
  limit?: number
  /** `#<single letter>` tag filters, e.g. { t: ['thing'] }. */
  tags: Record<string, string[]>
}

const MAX_FILTER_VALUES = 64

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, MAX_FILTER_VALUES) : undefined
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)

/** A client's filter, reduced to what we understand and bounded in size. An
 *  unknown field is ignored rather than refused, as NIP-01 asks. */
export function parseFilter(raw: unknown): Filter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const f = raw as Record<string, unknown>
  const tags: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(f)) {
    if (/^#[a-zA-Z]$/.test(k)) {
      const vals = strings(v)
      if (vals) tags[k.slice(1)] = vals
    }
  }
  const kinds = Array.isArray(f.kinds) ? f.kinds.filter((k): k is number => typeof k === 'number').slice(0, MAX_FILTER_VALUES) : undefined
  return { ids: strings(f.ids), authors: strings(f.authors), kinds, since: int(f.since), until: int(f.until), limit: int(f.limit), tags }
}

export function matches(ev: NostrEvent, f: Filter): boolean {
  if (f.ids && !f.ids.includes(ev.id)) return false
  if (f.authors && !f.authors.includes(ev.pubkey)) return false
  if (f.kinds && !f.kinds.includes(ev.kind)) return false
  if (f.since !== undefined && ev.created_at < f.since) return false
  if (f.until !== undefined && ev.created_at > f.until) return false
  for (const [name, wanted] of Object.entries(f.tags)) {
    if (!ev.tags.some((t) => t[0] === name && t[1] !== undefined && wanted.includes(t[1]))) return false
  }
  return true
}

// ── The operator's commands ──────────────────────────────────────────────────
//
// Taking down a letter or refusing a key is asked for over HTTP, in the shape
// of NIP-86, by a request that carries a NIP-98 event: a signature over the
// address, the method and the hash of the body, made a moment ago by a key the
// deployment names in ADMIN_PUBKEYS. With no such key named, nobody can.

export const HTTP_AUTH_KIND = 27235
/** Seconds either side of now that an authorisation is good for. */
export const AUTH_WINDOW_SECONDS = 60

const fromBase64 = (b64: string): string | null => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

export const sha256Hex = (bytes: Uint8Array): string => hex(sha256(bytes))

/** Why this request is not an operator's, or null if it is. */
export function adminAuthError(header: string | null, url: string, body: Uint8Array, admins: ReadonlySet<string>, nowSeconds: number): string | null {
  if (admins.size === 0) return 'this relay has no operator key'
  const m = /^Nostr ([A-Za-z0-9+/=]{1,8000})$/.exec(header ?? '')
  const json = m ? fromBase64(m[1]!) : null
  if (!json) return 'no Authorization: Nostr <event>'
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return 'the authorisation is not JSON'
  }
  const shape = shapeError(raw)
  if (shape) return shape
  const ev = raw as NostrEvent
  if (ev.kind !== HTTP_AUTH_KIND) return `the authorisation is not kind ${HTTP_AUTH_KIND}`
  if (!admins.has(ev.pubkey)) return 'not an operator key'
  if (Math.abs(nowSeconds - ev.created_at) > AUTH_WINDOW_SECONDS) return 'the authorisation is too old, or this clock is wrong'
  let u: string
  try {
    u = new URL(firstTag(ev, 'u') ?? '').href
  } catch {
    return 'the authorisation names no address'
  }
  if (u !== new URL(url).href) return 'the authorisation is for another address'
  if (firstTag(ev, 'method') !== 'POST') return 'the authorisation is for another method'
  if (firstTag(ev, 'payload') !== sha256Hex(body)) return 'the authorisation is for another request'
  if (!verifyEvent(ev)) return 'the authorisation is not signed by its key'
  return null
}

export const ADMIN_METHODS = ['supportedmethods', 'banpubkey', 'allowpubkey', 'listbannedpubkeys', 'banletter', 'allowletter', 'listbannedletters'] as const
export type AdminMethod = (typeof ADMIN_METHODS)[number]

/** A request reduced to what it may be: a known method and, for those that
 *  take one, a 64-hex key or letter hash. Or why not. */
export function parseAdmin(body: string): { method: AdminMethod; target: string } | string {
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    return 'not JSON'
  }
  const r = raw as { method?: unknown; params?: unknown }
  if (!r || typeof r.method !== 'string' || !(ADMIN_METHODS as readonly string[]).includes(r.method)) return 'unknown method'
  const method = r.method as AdminMethod
  if (method === 'supportedmethods' || method.startsWith('list')) return { method, target: '' }
  const target = Array.isArray(r.params) && typeof r.params[0] === 'string' ? r.params[0].toLowerCase() : ''
  if (!HEX64.test(target)) return 'the first parameter must be 64 hex characters'
  return { method, target }
}
