import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromHex, toHex } from '../../format/index.js'

// ── Nostr events carrying things ─────────────────────────────────────────────
//
// A relay is a way for a thing to reach somebody who never asked for it. That
// is the only thing the shell could not do: until now every thing arrived
// because a human handed over its bytes.
//
// Nothing about trust changes. A relay is untrusted exactly as a file, a URL
// and a torrent are untrusted: the bytes go through admission and nothing a
// relay says decides anything. What a relay adds is REACH, not authority.

/** Our kind, in the regular range (NIP-01: 1000–9999 are stored by relays).
 *  Ours until something else has to read it. */
export const THING_KIND = 3400

/** The encryption-scheme id written into Author.e when binding a nostr key.
 *  Nothing in the format fixed a value, so this is ours; it names the curve
 *  and encoding rather than a NIP, because that is what a reader must know. */
export const NOSTR_ENC_SCHEME = 'nostr-x-only'

/** Bundles bigger than this travel as a POINTER instead of inline. A comment
 *  or a vote is a couple of KB and goes whole, which is the entire reason a
 *  forum can work on relays alone; an article with video would flood one. */
export const MAX_INLINE_BUNDLE = 32 * 1024

/** The allowance for the two letters that carry a set of passport proofs. Six
 *  proofs are about 120 KB, far over the cap above, and neither letter can
 *  fall back on a pointer: a ballot vote must not lead back to its voter, and
 *  a pointer is a magnet served from an address. Raised for these types and no
 *  others, so the argument above still holds for everything else. */
export const MAX_INLINE_PROOF_BUNDLE = 160 * 1024
const PROOF_TYPES: ReadonlySet<string> = new Set(['passport-proof', 'ballot-vote'])

/** How large a letter of this type may be and still travel whole in an event. */
export function inlineCap(type: string): number {
  return PROOF_TYPES.has(type) ? MAX_INLINE_PROOF_BUNDLE : MAX_INLINE_BUNDLE
}

export interface NostrEvent {
  id: string
  pubkey: string
  created_at: number
  kind: number
  tags: string[][]
  content: string
  sig: string
}

/** Tag names are DELIBERATELY namespaced rather than reusing e/p/a. Those have
 *  established meanings over nostr ids; our hashes are a different namespace,
 *  and colliding quietly would be worse than being verbose. */
export const TAG = {
  topic: 't',
  /** sha256 of the thing, as NIP-94 uses `x` for a file hash. */
  hash: 'x',
  type: 'thing-type',
  group: 'thing-group',
  reply: 'thing-reply',
  fetch: 'thing-fetch',
  /** What a POINTER says its thing is called. The poster's claim about bytes
   *  nobody has read; an inline event has no use for it. */
  title: 'thing-title',
  /** How many bytes a POINTER says its thing is, as a decimal number. The
   *  poster's word, like the title: it lets a reader decide whether to fetch,
   *  and whoever fetches holds the transfer to it. */
  size: 'thing-size'
} as const

/** A title tag longer than this is ignored whole, not trimmed: what is shown
 *  is cut much shorter anyway (library/title.ts). */
export const MAX_TITLE_TAG = 512

export interface ThingEventInput {
  envelopeHash: string
  type: string
  /** Inline bundle bytes, or omitted when this event is a pointer. */
  bundle?: Uint8Array
  /** Where to get it, when the bundle is too large to carry. */
  fetchLocator?: string
  /** Pointer only: what the thing calls itself, for a row nobody can open yet. */
  title?: string
  /** Pointer only: the bundle's size in bytes. */
  size?: number
  group?: string
  replyTo?: string
  createdAt: number
}

const firstTag = (ev: NostrEvent, name: string): string | null => {
  for (const t of ev.tags) if (t[0] === name && typeof t[1] === 'string') return t[1]
  return null
}

/** The NIP-01 serialization an event's id is the sha256 of. Order is fixed by
 *  the spec: it is a positional array, not an object. */
function serializeForId(ev: Omit<NostrEvent, 'id' | 'sig'>): string {
  return JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])
}

export function eventId(ev: Omit<NostrEvent, 'id' | 'sig'>): string {
  return toHex(sha256(new TextEncoder().encode(serializeForId(ev))))
}

/** Build and sign an event announcing a thing. */
export async function buildThingEvent(
  input: ThingEventInput,
  nostrPrivkey: Uint8Array
): Promise<NostrEvent> {
  const tags: string[][] = [
    [TAG.topic, 'thing'],
    [TAG.hash, input.envelopeHash],
    [TAG.type, input.type]
  ]
  if (input.group) tags.push([TAG.group, input.group])
  if (input.replyTo) tags.push([TAG.reply, input.replyTo])
  if (input.fetchLocator) tags.push([TAG.fetch, input.fetchLocator])
  if (input.fetchLocator && !input.bundle && input.title) tags.push([TAG.title, input.title])
  if (input.fetchLocator && !input.bundle && input.size !== undefined && Number.isSafeInteger(input.size) && input.size > 0) tags.push([TAG.size, String(input.size)])

  const unsigned = {
    pubkey: toHex(schnorr.getPublicKey(nostrPrivkey)),
    created_at: input.createdAt,
    kind: THING_KIND,
    tags,
    content: input.bundle ? base64(input.bundle) : ''
  }
  const id = eventId(unsigned)
  const sig = toHex(await schnorr.sign(fromHex(id), nostrPrivkey))
  return { ...unsigned, id, sig }
}

/** Build an event for a letter under a key made for this one event and then
 *  forgotten, for a letter whose author must not be linked to its poster: a
 *  ballot vote is signed by a key that names nobody, and posting it under the
 *  voter's own relay key would name them after all. Unlike a sealed letter the
 *  event still says what it carries -- the letter is public, only its sender
 *  is not. */
export async function buildAnonymousThingEvent(input: ThingEventInput): Promise<NostrEvent> {
  const oneTime = secp256k1.utils.randomSecretKey()
  try {
    return await buildThingEvent(input, oneTime)
  } finally {
    oneTime.fill(0)
  }
}

/** The `thing-type` of an event carrying a SEALED letter. Nothing else about
 *  the letter is said: its real type is inside the ciphertext. */
export const SEALED_TYPE = 'sealed'

/** Build an event carrying a sealed letter, signed by a key made for this one
 *  event and then forgotten.
 *
 *  Posting under your own nostr key would undo the seal's best property:
 *  outsiders cannot see who wrote a sealed letter, but they could see who
 *  POSTED it. So the event says only what the relay needs to carry it -- the
 *  topic, the hash of these exact (encrypted) bytes, and that it is sealed. No
 *  envelope hash, no type, no reply or forum tags: each would be a fact about
 *  the letter, and the hash of the ciphertext is different every time anything
 *  is sealed, so it says nothing about what is inside. */
export async function buildSealedEvent(tar: Uint8Array, createdAt: number): Promise<NostrEvent> {
  const oneTime = secp256k1.utils.randomSecretKey()
  try {
    const unsigned = {
      pubkey: toHex(schnorr.getPublicKey(oneTime)),
      created_at: createdAt,
      kind: THING_KIND,
      tags: [
        [TAG.topic, 'thing'],
        [TAG.hash, toHex(sha256(tar))],
        [TAG.type, SEALED_TYPE]
      ],
      content: base64(tar)
    }
    const id = eventId(unsigned)
    const sig = toHex(await schnorr.sign(fromHex(id), oneTime))
    return { ...unsigned, id, sig }
  } finally {
    oneTime.fill(0)
  }
}

/** NIP-09: a key asking a relay to take down events it posted. */
export const DELETION_KIND = 5

/** Build a request to take down events this key posted. A relay acts on it
 *  only for events under the same key, so it has to be signed by the key the
 *  events were posted with -- which is why a letter sent under a one-time key
 *  (a sealed letter, a ballot vote) cannot be taken down by anyone. */
export async function buildDeletionEvent(eventIds: string[], nostrPrivkey: Uint8Array, createdAt: number): Promise<NostrEvent> {
  const unsigned = {
    pubkey: toHex(schnorr.getPublicKey(nostrPrivkey)),
    created_at: createdAt,
    kind: DELETION_KIND,
    tags: eventIds.map((id) => ['e', id]),
    content: ''
  }
  const id = eventId(unsigned)
  const sig = toHex(await schnorr.sign(fromHex(id), nostrPrivkey))
  return { ...unsigned, id, sig }
}

/** What an event says about the letter it carries, without unpacking it. */
export interface ThingEventSummary {
  eventId: string
  pubkey: string
  createdAt: number
  envelopeHash: string
  type: string
  /** True when the event points at the letter instead of carrying it. */
  pointer: boolean
  /** Bytes of the bundle carried inline; 0 for a pointer. */
  bytes: number
}

/** Check an event a relay listed is a real letter event, and describe it.
 *  The same checks as parseThingEvent, without decoding the bundle. */
export function summarizeThingEvent(raw: unknown): ThingEventSummary | null {
  const ev = raw as NostrEvent
  if (!ev || typeof ev !== 'object' || ev.kind !== THING_KIND) return null
  for (const f of ['id', 'pubkey', 'sig', 'content'] as const) if (typeof ev[f] !== 'string') return null
  if (!Array.isArray(ev.tags) || typeof ev.created_at !== 'number' || !/^[0-9a-f]{64}$/.test(ev.pubkey)) return null
  if (!ev.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) return null
  if (eventId(ev) !== ev.id) return null
  try {
    if (!schnorr.verify(fromHex(ev.sig), fromHex(ev.id), fromHex(ev.pubkey))) return null
  } catch {
    return null
  }
  const envelopeHash = firstTag(ev, TAG.hash)
  if (!envelopeHash || !/^[0-9a-f]{64}$/.test(envelopeHash)) return null
  return {
    eventId: ev.id,
    pubkey: ev.pubkey,
    createdAt: ev.created_at,
    envelopeHash,
    type: firstTag(ev, TAG.type) ?? '',
    pointer: ev.content.length === 0,
    bytes: Math.floor((ev.content.length * 3) / 4)
  }
}

export interface ParsedThingEvent {
  event: NostrEvent
  envelopeHash: string
  type: string
  group: string | null
  replyTo: string | null
  fetchLocator: string | null
  /** The `thing-title` tag as posted: unsanitized, bounded only in length. */
  title: string | null
  /** The `thing-size` tag: what the poster says the bundle weighs, in bytes. Null if absent or not a plain number. */
  size: number | null
  bundle: Uint8Array | null
}

/** Check an event is well-formed and really signed by the key it names.
 *
 *  This verifies the EVENT only. Whether the thing inside is any good is
 *  admission's business, and whether the person who signed the event is the
 *  person who signed the thing is a separate question the shell answers by
 *  comparing this pubkey against the thing's own author.ek. */
export function parseThingEvent(raw: unknown, maxBundleBytes: number): ParsedThingEvent | { error: string } {
  const ev = raw as NostrEvent
  if (!ev || typeof ev !== 'object') return { error: 'not an object' }
  if (ev.kind !== THING_KIND) return { error: `kind ${String(ev.kind)} is not a letter` }
  for (const f of ['id', 'pubkey', 'sig', 'content'] as const) {
    if (typeof ev[f] !== 'string') return { error: `missing ${f}` }
  }
  if (!Array.isArray(ev.tags) || typeof ev.created_at !== 'number') return { error: 'malformed' }
  if (!/^[0-9a-f]{64}$/.test(ev.pubkey)) return { error: 'bad pubkey' }

  // The id is a hash of the content, so a mismatch means the event was edited
  // in flight -- check it before spending a signature verification on it.
  if (eventId(ev) !== ev.id) return { error: 'id does not match the event' }
  try {
    if (!schnorr.verify(fromHex(ev.sig), fromHex(ev.id), fromHex(ev.pubkey))) return { error: 'bad signature' }
  } catch {
    return { error: 'bad signature' }
  }

  const envelopeHash = firstTag(ev, TAG.hash)
  if (!envelopeHash || !/^[0-9a-f]{64}$/.test(envelopeHash)) return { error: 'no usable letter hash' }

  let bundle: Uint8Array | null = null
  if (ev.content.length > 0) {
    // Bound BEFORE decoding: base64 is 4/3, so the encoded length already tells
    // us whether the bytes could possibly be within the cap.
    // The cap depends on what the event says it carries (inlineCap). That is
    // only the event's word; whoever ingests the bundle holds it to it.
    const cap = PROOF_TYPES.has(firstTag(ev, TAG.type) ?? '') ? Math.max(maxBundleBytes, MAX_INLINE_PROOF_BUNDLE) : maxBundleBytes
    // (Up to two of those bytes may be padding, so the exact check follows.)
    if ((ev.content.length * 3) / 4 - 2 > cap) return { error: 'inline bundle over the size cap' }
    try {
      bundle = unbase64(ev.content)
    } catch {
      return { error: 'content is not base64' }
    }
    if (bundle.length > cap) return { error: 'inline bundle over the size cap' }
  }
  return {
    event: ev,
    envelopeHash,
    type: firstTag(ev, TAG.type) ?? '',
    group: firstTag(ev, TAG.group),
    replyTo: firstTag(ev, TAG.reply),
    fetchLocator: firstTag(ev, TAG.fetch),
    title: ((t) => (t && t.length <= MAX_TITLE_TAG ? t : null))(firstTag(ev, TAG.title)),
    size: ((t) => (t && /^[1-9][0-9]{0,15}$/.test(t) && Number.isSafeInteger(Number(t)) ? Number(t) : null))(firstTag(ev, TAG.size)),
    bundle
  }
}

function base64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function unbase64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
