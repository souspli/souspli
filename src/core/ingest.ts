import { buildBundle, jsToCbor, toHex as hex, type AdmissionResult } from '../format/index.js'
import { NOSTR_ENC_SCHEME } from '../shell/nostr/event.js'
import { starterByKey, starterBytes } from '../shell/starters/index.js'
import { refTarget } from '../shell/library/index.js'
import { RETIRED_FORUMS, type CoreContext } from './deps.js'
import type { Members } from './members.js'

export type Ingest = ReturnType<typeof createIngest>

export function summarize(r: AdmissionResult): Record<string, unknown> {
  if (r.status === 'valid') {
    return {
      status: 'valid',
      sealed: r.sealed,
      type: r.manifest.type,
      envelopeHash: hex(r.envelopeHash),
      author: { scheme: r.envelope.author.s, k: hex(r.envelope.author.k) },
      // The encryption key the author BOUND to this thing, if any (§5.2). It is
      // covered by the signature, so it is the author saying which other key
      // speaks for them -- which is what makes "did this person really post
      // this to the relay?" a question with an answer.
      encScheme: r.envelope.author.e ?? null,
      encKey: r.envelope.author.ek ? hex(r.envelope.author.ek) : null,
      attachments: [...r.manifest.att.keys()]
    }
  }
  if (r.status === 'invalid') return { status: 'invalid', reason: r.reason }
  if (r.status === 'unverifiable') return { status: 'unverifiable', scheme: r.scheme }
  return { status: 'not-for-me' }
}

export function createIngest(
  { library, seedStore, keyring, admission, credentials, notifyFeedChanged }: CoreContext,
  { checkCredentialOf }: Members
) {
  /** Admit bytes and put them in the library.
   *
   *  `expect` is the hash the bytes were supposed to be. It exists for the
   *  fetch-a-pointer path: a relay advertised hash X, and what came back must
   *  BE X. A validly signed other thing is still a refusal -- the human asked
   *  for one thing, and quietly keeping a different one because it happened to
   *  verify is not what they asked for. So the check runs before the store,
   *  and on a mismatch nothing is kept at all. */
  async function ingestBytes(
    raw: Uint8Array,
    expect?: string,
    expectAuthor?: { scheme: string; key: string } | null,
    expectType?: string,
    /** A letter too big to pass through here whole. `raw` is then its small
     *  parts alone (envelope, manifest, program); its attachments are already
     *  in the blob store, each hashed by the host as it was written (their
     *  hashes are `external`); and the whole bundle is already in the seed
     *  store under `tarHash`. Admission is otherwise exactly the same. */
    big?: { external: ReadonlySet<string>; tarHash: string }
  ): Promise<Record<string, unknown>> {
    const result = await admission.admit(raw, keyring.unsealer, big?.external)
    // Only a public letter comes this way: a sealed one's parts are checked as
    // plaintext, which nobody hashed on the way to disk.
    if (big && result.status === 'valid' && result.sealed) return { status: 'invalid', reason: 'a private letter this large cannot be opened yet' }
    // An event that was let through over the ordinary inline cap because of
    // the type it claimed (inlineCap) is held to that claim. Nothing is kept.
    if (result.status === 'valid' && expectType !== undefined && result.manifest.type !== expectType) {
      return { status: 'invalid', reason: `sent as a ${expectType}, which it is not` }
    }
    if (result.status === 'valid' && expect !== undefined && hex(result.envelopeHash) !== expect) {
      return {
        status: 'invalid',
        reason: `this is a different letter: asked for ${expect.slice(0, 12)}…, got ${hex(result.envelopeHash).slice(0, 12)}…`,
        expected: expect,
        got: hex(result.envelopeHash)
      }
    }
    // Fetched because of a subscription, not a press: the human consented to
    // ONE author's letters, so a letter signed by anybody else is refused even
    // if the subscribed relay key pointed at it. Nothing is kept.
    if (
      result.status === 'valid' &&
      expectAuthor &&
      (result.envelope.author.s !== expectAuthor.scheme || hex(result.envelope.author.k).toLowerCase() !== expectAuthor.key)
    ) {
      return {
        status: 'invalid',
        reason: `not by the author you subscribed to: signed by ${hex(result.envelope.author.k).slice(0, 12)}…, not ${expectAuthor.key.slice(0, 12)}…`
      }
    }
    // A forum retired here (joined.ts): its own letter and what is posted into
    // it are not kept, wherever they come from. A relay that still has them
    // would otherwise put the forum back at the next connection.
    if (result.status === 'valid' && !result.sealed) {
      let retired: unknown = []
      try {
        retired = JSON.parse(library.getSetting(RETIRED_FORUMS) ?? '[]')
      } catch {
        /* an unreadable list retires nothing */
      }
      if (Array.isArray(retired) && retired.length > 0) {
        const about = [hex(result.envelopeHash), refTarget(result.manifest.args, 'inGroup'), result.envelope.path ?? null]
        if (about.some((h) => h !== null && retired.includes(h))) return { status: 'invalid', reason: 'this belongs to a forum you retired. Open an invitation to it to have it back' }
      }
    }
    if (result.status === 'valid') {
      // Whether the envelope was NEW matters to the caller: a bundle you
      // already hold is admitted and valid, but nothing was added, and a
      // caller that reports "done" regardless would be asserting something
      // untrue. Envelope hashes are content-derived, so re-ingesting the same
      // bytes -- or authoring something byte-identical to what you already
      // have -- lands here legitimately.
      // Seed the raw admitted bundle so it can be re-served by bundle:<hash>.
      // FIRST: a process killed between the two then leaves a spare file,
      // rather than a letter whose original bytes are missing (which, for a
      // sealed one, is the only way to open it after a restart). A sealed
      // row whose tar was not yet noted is matched to it at the next start.
      const tarHash = big ? big.tarHash : seedStore.put(raw)
      const stored = library.store(result, Date.now())
      if (result.sealed) library.noteSealedBundle(hex(result.envelopeHash), tarHash)
      else library.noteBundleTar(hex(result.envelopeHash), tarHash)
      // Whatever route it took, holding it settles any offer of it. A pointer
      // fetched, a file dropped in, a bundle pasted -- all the same once the
      // thing is here.
      library.dropOffer(hex(result.envelopeHash))
      // A credential letter's proofs are checked as it arrives, off to the
      // side, so that a forum which admits by proof already knows the verdict
      // when it is next drawn. Nothing waits on it.
      if (credentials.covers(result.manifest.type) && !result.sealed) checkCredentialOf(hex(result.envelopeHash))
      notifyFeedChanged()
      return { ...summarize(result), duplicate: !stored.inserted }
    }
    return summarize(result)
  }

  /** Sign a built-in type with these args, as you, and admit it. */
  async function signStarter(
    starterKey: string,
    type: string,
    args: Record<string, unknown>,
    created?: number
  ): Promise<{ envelopeHash?: string; error?: string }> {
    const starter = starterByKey(starterKey)
    if (!starter) return { error: `the ${type} program is missing` }
    const tar = await buildBundle(keyring.signer, {
      program: starterBytes(starter),
      type,
      args: jsToCbor(args),
      attachments: new Map(),
      enc: { e: NOSTR_ENC_SCHEME, ek: keyring.identity.nostrPubkey },
      ...(created !== undefined ? { created } : {})
    })
    const outcome = await ingestBytes(tar)
    if (outcome.status !== 'valid' || typeof outcome.envelopeHash !== 'string') {
      return { error: String(outcome.reason ?? outcome.status) }
    }
    return { envelopeHash: outcome.envelopeHash }
  }

  return { ingestBytes, signStarter }
}
