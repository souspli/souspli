import { buildSealedBundle, jsToCbor } from '../format/index.js'
import { MAX_INLINE_BUNDLE, NOSTR_ENC_SCHEME, buildSealedEvent } from '../shell/nostr/event.js'
import { starterByKey, starterBytes } from '../shell/starters/index.js'
import { HEX64, type CoreContext } from './deps.js'
import type { Posting } from './posting.js'

// ── Reporting a post ─────────────────────────────────────────────────────────
//
// A report is a private comment on the post, sealed to the people the app says
// handle reports (CoreDeps.reportTo) and to nobody else, and sent the way any
// sealed letter is: under a key made for that one event, so the relay learns
// that something was sent and not by whom, to whom, or about what.
//
// The reported letter rides inside when it fits, as it does when one person
// sends a letter to another with a comment. Whoever reads the report then has
// what was reported even if its author has since taken it down.
//
// It is signed by the reporter, so the readers know who is telling them. It is
// not sealed to the reporter and not kept here: there is nothing to look back
// on, and nothing on the phone that says a report was made.

/** The name and type an enclosed letter travels under, in a report as in a
 *  letter sent on with a comment (main.ts). */
export const ENCLOSED_NAME = 'enclosed.thing'
export const ENCLOSED_MIME = 'application/x-souspli-thing'

export const MAX_REPORT_REASON = 80
export const MAX_REPORT_NOTE = 1000

const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16))

export function createReporting({ library, keyring, nostr, reportTo }: CoreContext, { exportThing, sendToRelays }: Posting) {
  /** The key each reader's letters are sealed to: the newest one they bound to
   *  a public letter held here, which they signed, or else the one the app was
   *  built with. */
  function readers(): Uint8Array[] {
    return (reportTo ?? []).map((r) => {
      const bound = library.encKeyFor(r.scheme, r.key)
      return unhex(bound?.scheme === NOSTR_ENC_SCHEME && HEX64.test(bound.key) ? bound.key : r.encKey)
    })
  }

  async function forumReport(envelopeHash: unknown, reason: unknown, note: unknown): Promise<Record<string, unknown>> {
    const to = readers()
    if (to.length === 0) return { error: 'this app has nobody to send a report to' }
    const row = typeof envelopeHash === 'string' && HEX64.test(envelopeHash) ? library.get(envelopeHash) : null
    if (!row) return { error: 'that letter is not in your library' }
    const why = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : ''
    if (!why || why.length > MAX_REPORT_REASON) return { error: 'a report needs a reason' }
    const more = typeof note === 'string' ? note.trim() : ''
    if (more.length > MAX_REPORT_NOTE) return { error: `keep what you add under ${MAX_REPORT_NOTE} characters` }
    if (nostr.status().length === 0) return { error: 'Not sent: no relay is connected' }
    const starter = starterByKey('starter:comment')
    if (!starter) return { error: 'the comment program is missing' }

    const body = `Report: ${why}${more ? `\n\n${more}` : ''}`
    const seal = (attachments: Map<string, { bytes: Uint8Array; mime?: string }>): Promise<Uint8Array> =>
      buildSealedBundle(keyring.signer, to, {
        program: starterBytes(starter),
        type: 'comment',
        args: jsToCbor({ body, replyTo: row.envelopeHash }),
        attachments,
        enc: { e: NOSTR_ENC_SCHEME, ek: keyring.identity.nostrPubkey }
      })
    const exported = exportThing(row.envelopeHash)
    let tar = 'error' in exported ? null : await seal(new Map([[ENCLOSED_NAME, { bytes: exported.tar, mime: ENCLOSED_MIME }]]))
    // Too large to ride inside: the report names it, and its readers hold it or can ask.
    if (!tar || tar.length > MAX_INLINE_BUNDLE) tar = await seal(new Map())
    if (tar.length > MAX_INLINE_BUNDLE) return { error: 'that report is too long to send' }

    const sent = await sendToRelays(await buildSealedEvent(tar, Math.floor(Date.now() / 1000)))
    if (sent.posted === 0) return { error: `Not sent: ${sent.replies.find((r) => r.message)?.message || 'the relay did not take it'}` }
    return { sent: true, readers: to.length }
  }

  return { forumReport }
}
