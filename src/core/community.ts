import { admitBundle, parseBundle, toHex as hex } from '../format/index.js'
import type { CoreContext } from './deps.js'
import type { Ingest } from './ingest.js'
import type { Intake } from './intake.js'

export type Community = ReturnType<typeof createCommunity>

export function createCommunity(d: CoreContext, { ingestBytes }: Ingest, { addRelay }: Intake) {
  const { library, record } = d

  // ── The suggested community ────────────────────────────────────────────────
  // What the chrome needs in order to OFFER the project's relay and welcome
  // forum, and the one call that acts on a yes. Nothing in here runs on its
  // own: the relay list starts empty and stays empty until a person, having
  // read what it costs, asks for this.

  /** Whether there is anything left to offer, and what. */
  function communityState(): Record<string, unknown> {
    const relay = d.community.relay()
    const forum = d.community.forum()
    let forumHash: string | null = null
    if (forum) {
      try {
        const r = admitBundle(parseBundle(forum))
        if (r.status === 'valid') forumHash = hex(r.envelopeHash)
      } catch {
        /* a broken bundled forum is simply not offered */
      }
    }
    return {
      relay,
      relayAdded: library.relays().includes(relay),
      forumAvailable: forumHash !== null,
      forumHeld: forumHash !== null && library.get(forumHash) !== null,
      forumHash
    }
  }

  /** The human said yes. Adds the relay exactly as typing it into the Relays
   *  window would, and admits the forum letter through the ordinary gate. */
  async function joinCommunity(): Promise<Record<string, unknown>> {
    const added = addRelay(d.community.relay())
    if (added.error) return added
    let forumHash: string | null = null
    const forum = d.community.forum()
    if (forum) {
      const outcome = await ingestBytes(forum)
      if (outcome.status === 'valid' && typeof outcome.envelopeHash === 'string') forumHash = outcome.envelopeHash
      else record({ type: 'welcome-rejected', reason: `forum: ${String(outcome.reason ?? outcome.status)}` })
    }
    return { ...communityState(), joined: true, forumHash }
  }

  return { communityState, joinCommunity }
}
