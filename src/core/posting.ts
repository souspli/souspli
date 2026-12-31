import { hash, parseBundle, toHex } from '../format/index.js'
import { isDraftId, refTarget } from '../shell/library/index.js'
import { MAX_INLINE_BUNDLE, buildAnonymousThingEvent, buildDeletionEvent, buildSealedEvent, buildThingEvent, inlineCap, type NostrEvent } from '../shell/nostr/event.js'
import type { RelayReply } from '../shell/nostr/index.js'
import type { CoreContext } from './deps.js'
import type { Members } from './members.js'

// ── Sending a letter out ─────────────────────────────────────────────────────

export type Posting = ReturnType<typeof createPosting>

export function createPosting(d: CoreContext, { inGroupOf }: Members) {
  const { library, seedStore, keyring, nostr, record } = d

  /** Set once every tar held has been read into the index (bundle_tars). */
  const TAR_INDEX_FLAG = 'bundle-tars-indexed-v1'

  /** The tar(s) in the seed store that hold this letter. The seed store is
   *  keyed by the tar's own hash, so the library keeps an index from letter to
   *  tar, written as each letter is admitted.
   *
   *  A library from before the index has tars it does not list. The first
   *  lookup that misses reads every tar once and lists them all; after that a
   *  miss is a miss. It used to read and parse the whole store on EVERY call,
   *  which with thousands of letters held made each letter shared cost a
   *  gigabyte of reading at every start. */
  function seedTarHashesFor(envelopeHashHex: string): string[] {
    // A sealed letter's tar holds only ciphertext: its envelope hash is the
    // OUTER one, which no row is keyed by. The library recorded which tar it
    // came in when it was admitted.
    const sealedTar = library.sealedTarHash(envelopeHashHex)
    if (sealedTar) return seedStore.has(sealedTar) ? [sealedTar] : []
    const listed = (): string[] => library.bundleTars(envelopeHashHex).filter((t) => seedStore.has(t))
    const found = listed()
    if (found.length > 0 || library.hasFlag(TAR_INDEX_FLAG)) return found
    const began = Date.now()
    const pairs: { envelopeHash: string; tarHash: string }[] = []
    for (const tarHash of seedStore.list()) {
      const bytes = seedStore.readAll(tarHash)
      if (!bytes) continue
      try {
        pairs.push({ envelopeHash: toHex(hash(parseBundle(bytes).envelope)), tarHash })
      } catch {
        /* unparseable seed — leave it */
      }
    }
    library.noteBundleTars(pairs)
    library.setFlag(TAR_INDEX_FLAG)
    record({ type: 'tar-index-built', files: pairs.length, ms: Date.now() - began })
    return listed()
  }

  /** The bytes of a thing, ready to leave this machine as a .thing file.
   *
   *  These are the ORIGINAL admitted tar bytes, straight from the seed store —
   *  never a rebuild. buildBundle signs with the local keyring (that is what
   *  copyThing wants), so rebuilding here would re-author the thing: a thing
   *  received from someone else would leave over YOUR signature, and your own
   *  would arrive elsewhere under a different envelope hash. Copying the bytes
   *  keeps the signature, the hash, and the author intact, which is the whole
   *  point of a bundle being a flyer.
   *
   *  A sealed thing therefore exports its original ENCRYPTED tar — decrypted
   *  plaintext never reaches the disk (§7.1). The recipient can open it only if
   *  it was sealed to them, which is the format working, not a failure. */
  function exportThing(envelopeHash: string): { tar: Uint8Array; filename: string } | { error: string } {
    const info = exportInfo(envelopeHash)
    if ('error' in info) return info
    const tar = seedStore.readAll(info.tarHash)
    // Held, but too big to bring into memory: what works for a letter that
    // size is whatever reads it from where it lies (see exportInfo).
    if (!tar) return { error: `this letter is too large for that (${Math.round(info.size / 1048576)} MB): it can be shared, posted as a link and saved to a file` }
    return { tar, filename: info.filename }
  }

  /** Which stored bundle a thing is, how big, and what to call it: everything
   *  about leaving this machine that does not need the bytes in hand. A letter
   *  too big for memory is served, linked to and saved from the store's own
   *  file, and this is how those find it. */
  function exportInfo(envelopeHash: string): { tarHash: string; size: number; filename: string } | { error: string } {
    if (isDraftId(envelopeHash)) return { error: 'this is an unpublished draft — publish it first' }
    const row = library.get(envelopeHash)
    if (!row) return { error: 'not found' }
    const tarHash = seedTarHashesFor(envelopeHash)[0]
    // Seeds are retained for every admitted bundle and pruned only on delete,
    // so this is unreachable in practice — say something true if it happens.
    const size = tarHash ? (seedStore.size ? seedStore.size(tarHash) : (seedStore.readAll(tarHash)?.length ?? null)) : null
    if (!tarHash || size === null) return { error: 'the original bundle bytes are no longer held' }
    const safeType = (row.type.trim() || 'thing').replace(/[^a-z0-9-]/gi, '-')
    return { tarHash, size, filename: `${safeType}-${envelopeHash.slice(0, 8)}.thing` }
  }

  /** Send a thing to every connected relay. Deliberately an explicit act:
   *  nothing reaches a relay because it was merely published. */
  async function postToRelays(envelopeHash: unknown): Promise<Record<string, unknown>> {
    if (typeof envelopeHash !== 'string' || isDraftId(envelopeHash)) {
      return { error: 'a draft has nothing signed to post' }
    }
    const row = library.get(envelopeHash)
    if (!row) return { error: 'not found' }
    // A sealed letter goes its own way: under a one-time key, saying nothing.
    if (row.sealed) return postSealed(envelopeHash)
    if (nostr.status().length === 0) return { error: 'no relays — add one first' }
    // Its size decides how it travels, and is read off the store: only a
    // letter small enough to ride in the event is brought into memory.
    const info = exportInfo(envelopeHash)
    if ('error' in info) return { error: info.error }
    const cap = inlineCap(row.type)
    const inline = info.size <= cap
    const carried = inline ? seedStore.readAll(info.tarHash) : null
    if (inline && !carried) return { error: 'the original bundle bytes are no longer held' }
    // A ballot vote is signed by a key that names nobody. Posting it under
    // your own relay key would name you, and a pointer is a magnet served
    // from your address -- so it goes inline, under a key made for the one
    // event, or not at all. This holds for any vote you pass on, yours or not.
    if (row.type === 'ballot-vote') {
      if (!inline) {
        return {
          error: `too large to send through relays without pointing at you (${Math.ceil(info.size / 1024)} KB, the limit is ${cap / 1024} KB) — pass the vote on as a file`
        }
      }
      const event = await buildAnonymousThingEvent({ envelopeHash, type: row.type, bundle: carried!, createdAt: Math.floor(Date.now() / 1000) })
      return { ...(await sendToRelays(event)), inline: true, anonymous: true, eventId: event.id }
    }
    // Too big to carry: the event names the thing and says where to get it.
    // A locator is only honest if we are actually serving it, so the magnet
    // comes from the seeder and a thing that is not seeded says so.
    const locator = inline ? null : d.magnetFor(envelopeHash)
    if (!inline && !locator) {
      return { error: 'too large to post inline — start seeding it first, so the event can point at it' }
    }
    const replyTo = refTarget(library.load(envelopeHash)?.manifest.args ?? null)
    const forumOfPost = inGroupOf(envelopeHash)
    const event = await buildThingEvent(
      {
        envelopeHash,
        type: row.type,
        // A pointer says what it points at, since the row it becomes cannot.
        ...(inline ? { bundle: carried! } : { fetchLocator: locator!, size: info.size, ...(row.title ? { title: row.title } : {}) }),
        // `thing-group` is which FORUM this belongs to. A thing's own chain
        // path is a different fact entirely -- it says which line of versions
        // this is -- and tagging an event with it would put every amended
        // thing in a "group" named after itself.
        ...(forumOfPost ? { group: forumOfPost } : {}),
        ...(replyTo ? { replyTo } : {}),
        createdAt: Math.floor(Date.now() / 1000)
      },
      keyring.nostrSecret
    )
    return { ...(await sendToRelays(event)), inline, eventId: event.id }
  }

  /** Hand an event to every relay and report what each one said.
   *
   *  `posted` counts the relays that ACCEPTED it. Sending is not that: a relay
   *  can refuse an event, or say nothing, and the human pressed a button whose
   *  whole point is that the letter is now somewhere else. */
  async function sendToRelays(event: NostrEvent): Promise<{ posted: number; relays: number; replies: RelayReply[] }> {
    const replies = await nostr.publishAndWait(event)
    for (const r of replies) {
      if (r.outcome !== 'accepted') record({ type: 'relay-post-not-accepted', relay: r.url, outcome: r.outcome, reason: r.message })
    }
    return { posted: replies.filter((r) => r.outcome === 'accepted').length, relays: replies.length, replies }
  }

  /** Send a sealed letter to every relay, anonymously: the ENCRYPTED bytes it
   *  was sealed into, under a key made for this one event (buildSealedEvent).
   *  Inline only. A pointer would be a magnet, and a magnet is served from
   *  your address -- which is exactly what this is not supposed to reveal. */
  async function postSealed(envelopeHash: string): Promise<Record<string, unknown>> {
    const row = library.get(envelopeHash)
    if (!row?.sealed) return { error: 'not a sealed letter' }
    if (nostr.status().length === 0) return { error: 'no relays — add one first' }
    const tarHash = library.sealedTarHash(envelopeHash)
    const tar = tarHash ? seedStore.readAll(tarHash) : null
    if (!tar) return { error: 'the sealed bytes are no longer held' }
    if (tar.length > MAX_INLINE_BUNDLE) {
      return {
        error: `too large to send privately through relays (${Math.ceil(tar.length / 1024)} KB, the limit is ${MAX_INLINE_BUNDLE / 1024} KB) — send it as a file`
      }
    }
    const event = await buildSealedEvent(tar, Math.floor(Date.now() / 1000))
    return { ...(await sendToRelays(event)), inline: true, sealed: true, eventId: event.id }
  }

  /** Have every relay stop handing out a letter we posted, and look again to
   *  see that it did: a relay may say yes and keep it. Null when none of them
   *  has it any more, or the reason that cannot be said. Copies already handed
   *  out are their readers', and so is a post of it by somebody else. */
  async function takeDown(envelopeHash: string): Promise<string | null> {
    const me = toHex(keyring.identity.nostrPubkey)
    const look = async (): Promise<{ url: string; ids: string[]; error: string | null }[]> =>
      (await nostr.listBy(me, undefined, envelopeHash)).map((l) => ({
        url: l.url,
        error: l.error,
        ids: l.events.filter((e) => e.envelopeHash === envelopeHash).map((e) => e.eventId)
      }))
    const found = await look()
    const unsure = found.find((l) => l.error)
    if (unsure) return `${unsure.url} could not be asked: ${unsure.error}`
    const holding = found.filter((l) => l.ids.length > 0)
    if (holding.length === 0) return null
    for (const { url, ids } of holding) {
      const [reply] = await nostr.publishAndWait(await buildDeletionEvent(ids, keyring.nostrSecret, Math.floor(Date.now() / 1000)), url)
      if (reply?.outcome !== 'accepted') return `${url} did not remove it${reply?.message ? `: ${reply.message}` : ''}`
    }
    const still = (await look()).find((l) => l.error || l.ids.length > 0)
    return still ? `${still.url} may still have it` : null
  }

  return { seedTarHashesFor, exportThing, exportInfo, postToRelays, sendToRelays, postSealed, takeDown }
}
