import type { AdmissionResult, Signer, Unsealer } from '../format/index.js'
import type { ProofFacts } from '../shell/credential/facts.js'
import type { Library } from '../shell/library/index.js'
import type { BlobStore } from '../shell/library/storage.js'
import type { NostrEvent } from '../shell/nostr/event.js'
import type { RelayListing, RelayReply, RelayStatus, Subscription } from '../shell/nostr/index.js'

// ── What the core needs from the app around it ───────────────────────────────
//
// src/core is what Souspli DOES with letters, relays and forums, whatever it is
// running on: the desktop shell (src/shell/main.ts) and the phone apps
// (souspli/souspli-mobile) both run this same code, so that a vote counts the
// same way in each. It has no window, no disk and no process of its own. All of
// that is handed to it here, and test/unit/boundary.test.ts and
// tsconfig.core.json keep it that way.

/** Something worth keeping a record of. Never letter contents. */
export type CoreEvent =
  | { type: 'relay-mismatch'; advertised: string; got: string }
  | { type: 'relay-refused'; relay: string; hash: string; reason: string }
  | { type: 'offer-refused'; hash: string; reason: string }
  | { type: 'welcome-rejected'; reason: string }
  | { type: 'forum-post-failed'; hash: string; reason: string }
  | { type: 'relay-post-not-accepted'; relay: string; outcome: string; reason: string }
  /** Every file in the seed store was read once, to list which letter each holds. */
  | { type: 'tar-index-built'; files: number; ms: number }
  /** The API's settings were changed on its page (counts only), or it could not start. */
  | { type: 'api-settings'; enabled: boolean; interfaces: number; keys: number }
  | { type: 'api-failed'; reason: string }
  /** A forum was retired here: how many letters went, and how many of yours came off relays. */
  | { type: 'forum-retired'; deleted: number; takenDown: number; notTakenDown: number }

export interface CoreDeps {
  library: Library
  /** The original bytes of every admitted letter, by the hash of those bytes. */
  seedStore: BlobStore
  /** This identity. The core asks it to sign and to open; it never sees the
   *  key that signs letters. */
  keyring: {
    readonly signer: Signer
    readonly unsealer: Unsealer
    readonly identity: { address: Uint8Array; nostrPubkey: Uint8Array }
    /** The relay key, which signs events and never a letter. */
    readonly nostrSecret: Uint8Array
  }
  /** The gate every letter passes, however it arrived. Decodes hostile bytes
   *  somewhere they can do no harm, and never throws because of them. */
  admission: { admit(raw: Uint8Array, unsealer?: Unsealer, external?: ReadonlySet<string>): Promise<AdmissionResult> }
  nostr: {
    status(): RelayStatus[]
    connect(url: string): void
    subscribe(sub: Subscription): void
    /** End a subscription made with subscribe. Optional: a host without it lets one lapse with the connection. */
    unsubscribe?(id: string): void
    publishAndWait(event: NostrEvent, only?: string): Promise<RelayReply[]>
    /** What each connected relay holds that this key posted: of one letter. */
    listBy(pubkey: string, timeoutMs: number | undefined, letter: string): Promise<RelayListing[]>
  }
  /** Passport credentials. An app that cannot check them covers no types and
   *  knows no verdicts; a forum that admits by proof then has no members it
   *  can vouch for, which is the truth. */
  credentials: {
    covers(type: string): boolean
    known(envelopeHash: string): { kind: string; status: string; proof?: ProofFacts } | null
    check(envelopeHash: string, request: { type: string; args: unknown; authorScheme: string; authorKey: string }): Promise<unknown>
  }
  /** The community the app suggests, and whether first run may offer it. */
  community: { relay(): string; forum(): Uint8Array | null; mayPrompt(): boolean }
  /** Fold offensive words in the forum until told otherwise, and decline to
   *  post them (wording.ts). The app stores ask this of a phone app. */
  filterWords?: boolean
  /** Who a report of a forum post is sealed to (report.ts): each one's signing
   *  key, and the encryption key to use until a letter of theirs binds a newer
   *  one. Hex. An app that gives none cannot send a report. */
  reportTo?: readonly { scheme: string; key: string; encKey: string }[]
  /** Where a letter too large to post whole can be had from this machine. */
  magnetFor(envelopeHash: string): string | null
  /** Whether a relay may name this place to fetch from. */
  followable(locator: string): boolean
  /** A pointer arrived from an author the human subscribed to. */
  owedOfferArrived(): void
  /** Start serving one of your letters, so that a pointer to it is honest.
   *  Resolves true once it is being served. A host that cannot serve leaves
   *  this out, and a letter too big for a relay event is then not posted. */
  serve?(envelopeHash: string): Promise<boolean>
  /** A pointer to a post in a forum was recorded as an offer. The host may
   *  fetch it without a press if the forum is one joined and the post is
   *  small by its poster's word; a host that leaves this out never does. */
  forumOfferArrived?(envelopeHash: string): void
  /** What is in the library changed, so anything drawn from it is stale. */
  changed(): void
  record(event: CoreEvent): void
}

/** What the parts of the core are given: the app's side, and the one way to say
 *  that something changed (index.ts), which also forgets what was worked out. */
export interface CoreContext extends CoreDeps {
  notifyFeedChanged(): void
}

/** The setting that lists forums retired here: their roots, as JSON (joined.ts, ingest.ts). */
export const RETIRED_FORUMS = 'forums-retired'

export const HEX64 = /^[0-9a-f]{64}$/
