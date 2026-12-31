import { hash, isSealed, parseBundle, toHex } from '../format/index.js'
import { sanitizeTitle } from '../shell/library/title.js'
import { MAX_INLINE_BUNDLE, NOSTR_ENC_SCHEME, SEALED_TYPE, TAG, type ParsedThingEvent } from '../shell/nostr/event.js'
import type { CoreContext } from './deps.js'
import type { Ingest } from './ingest.js'

// ── Letters arriving from relays ─────────────────────────────────────────────

export type Intake = ReturnType<typeof createIntake>

export function createIntake(d: CoreContext, { ingestBytes }: Ingest) {
  const { library, seedStore, nostr, record, notifyFeedChanged } = d

  /** The one subscription for now: every thing, from the cursor forward. Once
   *  forums exist this becomes one subscription per group. */
  const SUB_ALL = 'things'
  const subAll = (): { id: string; tags: Record<string, string[]>; since: number } => ({
    id: SUB_ALL,
    tags: { [TAG.topic]: ['thing'] },
    since: library.cursor(SUB_ALL)
  })

  /** A thing off a relay. Untrusted exactly like a file or a URL: the bytes go
   *  through admission and nothing the relay said decides anything. */
  async function onRelayThing(ev: ParsedThingEvent, url: string): Promise<void> {
    await handleRelayThing(ev, url)
    // The cursor moves only once the event has been fully DEALT WITH -- kept,
    // refused, or deliberately skipped. Moving it up front (when the event
    // merely parsed) loses a thing whose ingest is still in flight when the
    // app quits: the write never lands, the cursor is already past it, and no
    // reconnect ever asks for it again. An exception leaves the cursor where
    // it was, so the event is re-read rather than silently dropped.
    //
    // created_at is the POSTER's claim, so it is clamped. An event dated in the
    // year 3000 would otherwise push the cursor past everything real and make
    // the subscription silently deaf -- a one-line denial of service.
    const notFuture = Math.floor(Date.now() / 1000) + 3600
    if (ev.event.created_at > library.cursor(SUB_ALL) && ev.event.created_at <= notFuture) {
      library.setCursor(SUB_ALL, ev.event.created_at)
    }
  }

  /** One event, from parsed to stored. Separate from the cursor above so that
   *  every way of being done with an event -- including the early returns --
   *  advances it exactly once, and only after the work is actually done. */
  async function handleRelayThing(ev: ParsedThingEvent, url: string): Promise<void> {
    if (ev.type === SEALED_TYPE) return handleSealedEvent(ev, url)
    // A pointer rather than an inline bundle. Recorded as an OFFER and
    // deliberately not followed: this is the first thing in the shell that
    // could make the machine download because a stranger said to, and it does
    // not. Nothing is contacted until a human presses Fetch.
    if (!ev.bundle) {
      if (!ev.fetchLocator) return
      if (!d.followable(ev.fetchLocator)) {
        record({ type: 'offer-refused', hash: ev.envelopeHash, reason: 'locator scheme not followable from a relay' })
        return
      }
      const noted = library.recordOffer({
        envelopeHash: ev.envelopeHash,
        locator: ev.fetchLocator,
        relayUrl: url,
        poster: ev.event.pubkey,
        type: ev.type,
        inGroup: ev.group,
        replyTo: ev.replyTo,
        feed: feedTagOf(ev),
        // Sanitized before it is stored, like a letter's own title: it is a
        // stranger's text on its way into trusted chrome.
        title: ev.title ? sanitizeTitle(ev.title) : null,
        size: ev.size,
        now: Date.now()
      })
      if (noted) notifyFeedChanged()
      // The one exception to "nothing is fetched until a press": the human
      // subscribed to the author whose relay key posted this. Anyone else's
      // pointer stays an offer.
      if (noted && library.subscriptionForPoster(ev.event.pubkey)) d.owedOfferArrived()
      // And one more, narrower: a post into a forum you joined, small enough
      // by its poster's word. The host decides (and may not offer it at all);
      // a post that does not say how big it is waits for a press.
      else if (noted && ev.group) d.forumOfferArrived?.(ev.envelopeHash)
      return
    }
    const held = library.get(ev.envelopeHash) !== null
    if (!held) {
      const outcome = await ingestBytes(ev.bundle, undefined, undefined, ev.bundle.length > MAX_INLINE_BUNDLE ? ev.type : undefined)
      if (outcome.status !== 'valid') {
        record({
          type: 'relay-refused',
          relay: url,
          hash: ev.envelopeHash,
          reason: String(outcome.reason ?? outcome.status)
        })
        return
      }
      // The hash the event ADVERTISED must be the thing that arrived, or the
      // event pointed at one thing and carried another.
      if (outcome.envelopeHash !== ev.envelopeHash) {
        record({ type: 'relay-mismatch', advertised: ev.envelopeHash, got: String(outcome.envelopeHash) })
        return
      }
    }
    // Posting is not authoring. Anyone may rebroadcast anyone's thing, so who
    // handed it to us is recorded BESIDE the author the signature names --
    // equal only when the author bound this nostr key to the thing themselves.
    //
    // The bound key is read from the LIBRARY rather than from the ingest that
    // may not have happened: a thing arriving a second time, from a different
    // poster, must be attributed as accurately as the first time.
    const bound = library.boundEncKey(ev.envelopeHash)
    library.noteRelayArrival(
      ev.envelopeHash,
      url,
      ev.event.pubkey,
      bound !== null && bound.scheme === NOSTR_ENC_SCHEME && bound.key === ev.event.pubkey,
      Date.now()
    )
    if (!held) notifyFeedChanged()
  }

  /** Hashes of sealed tars that were not for us, so a relay replaying them
   *  (a reconnect, a second relay) costs a lookup rather than a trial
   *  decryption each time. Memory only: what you could not open is nobody's
   *  business, yours included. */
  const notForMe = new Set<string>()
  const MAX_NOT_FOR_ME = 10_000

  /** A sealed letter off a relay, posted under a one-time key. Its `x` is the
   *  hash of the ciphertext, not an envelope hash -- so the check is that the
   *  bytes ARE what the tag says, and the rest is admission's, as always.
   *
   *  Every reader receives every sealed letter and tries to open it; that is
   *  what not listing recipients costs. One that is not for you is dropped
   *  without a word: no row, no record, nothing in the feed. */
  async function handleSealedEvent(ev: ParsedThingEvent, url: string): Promise<void> {
    if (!ev.bundle) return // never a pointer: following one would name the sender's address
    const x = ev.envelopeHash
    if (toHex(hash(ev.bundle)) !== x) {
      record({ type: 'relay-mismatch', advertised: x, got: toHex(hash(ev.bundle)) })
      return
    }
    if (seedStore.has(x) || notForMe.has(x)) return
    try {
      if (!isSealed(parseBundle(ev.bundle).envelope)) {
        record({ type: 'relay-refused', relay: url, hash: x, reason: 'tagged sealed, but it is a public letter' })
        return
      }
    } catch (e) {
      record({ type: 'relay-refused', relay: url, hash: x, reason: (e as Error).message })
      return
    }
    const outcome = await ingestBytes(ev.bundle)
    if (outcome.status === 'not-for-me') {
      if (notForMe.size >= MAX_NOT_FOR_ME) notForMe.clear()
      notForMe.add(x)
      return
    }
    if (outcome.status !== 'valid') {
      record({ type: 'relay-refused', relay: url, hash: x, reason: String(outcome.reason ?? outcome.status) })
    }
    // No relay arrival is noted: the poster is a key made for that one event,
    // and "offered by" it would read as a fact about somebody.
  }

  /** The `thing-feed` tag: which of a publisher's feeds a pointer belongs to.
   *  Provisional, like every thing-* tag; a hint the poster chose. */
  function feedTagOf(ev: ParsedThingEvent): string | null {
    for (const t of ev.event.tags) if (t[0] === 'thing-feed' && typeof t[1] === 'string' && t[1].length <= 64) return t[1]
    return null
  }

  /** Talk to a relay, and ask it for things. Persisted, so it comes back on
   *  the next launch; the human added it, the shell never adds one itself. */
  function addRelay(input: unknown): Record<string, unknown> {
    const url = typeof input === 'string' ? input.trim() : ''
    if (!/^wss?:\/\/[^\s]+$/i.test(url)) return { error: 'a relay address looks like wss://relay.example' }
    library.addRelay(url, Date.now())
    nostr.connect(url)
    nostr.subscribe(subAll())
    return { added: url, relays: nostr.status() }
  }

  /** Reconnect to the relays the human added, and resume the subscription from
   *  where it left off. */
  function resumeRelays(): void {
    for (const url of library.relays()) nostr.connect(url)
    if (library.relays().length > 0) nostr.subscribe(subAll())
  }

  return { SUB_ALL, onRelayThing, addRelay, resumeRelays }
}
