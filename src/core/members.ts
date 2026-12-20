import { cborToJs } from '../format/index.js'
import { admitted, describeRule, passportRuleOf, type Candidate, type PassportRule } from '../shell/credential/gate.js'
import { refTarget } from '../shell/library/index.js'
import type { CoreContext } from './deps.js'
import type { Me } from './me.js'

/** Who each proof-admitting forum admits, worked out once per change to the library (see gateOf). */
export interface Gate {
  rule: PassportRule
  members: Map<string, Candidate>
}

export type Members = ReturnType<typeof createMembers>

export function createMembers({ library, keyring, credentials, notifyFeedChanged }: CoreContext, { myKeyHex }: Me) {
  /** Which forum a thing says it belongs to, or null. */
  function inGroupOf(envelopeHash: string): string | null {
    const stored = library.load(envelopeHash)
    return stored ? refTarget(stored.manifest.args, 'inGroup') : null
  }

  // ── Forums that admit by passport proof (credential/gate.ts) ───────────────
  //
  // A group whose args state `requires.passport` is not a list its keeper
  // wrote: its members are the authors of verified passport-proof letters
  // posted into it that satisfy the rule, one per passport. Every reader works
  // that out from the letters they hold, here, and everything a forum counts
  // -- posts, comments, votes -- then counts members only.
  //
  // Verdicts come from the credential service, which checks in an isolated
  // worker and remembers. This code never waits for one: an unchecked proof is
  // sent to be checked and simply is not a member yet; when its verdict lands
  // the feed is redrawn.
  const keyId = (scheme: string, key: string): string => `${scheme}:${key.toLowerCase()}`

  const gateMemo = new Map<string, Gate | null>()

  function checkCredentialOf(envelopeHash: string): void {
    const stored = library.load(envelopeHash)
    if (!stored) return
    void credentials
      .check(envelopeHash, {
        type: stored.manifest.type,
        args: cborToJs(stored.manifest.args),
        authorScheme: stored.row.authorScheme,
        authorKey: stored.row.authorKey
      })
      .then(() => notifyFeedChanged())
      .catch(() => {})
  }

  /** The gate on the forum rooted at `rootHash`, or null when it admits anyone. */
  function gateOf(rootHash: string): Gate | null {
    const memo = gateMemo.get(rootHash)
    if (memo !== undefined) return memo
    const current = library.groupCurrent(rootHash)
    const stored = current ? library.load(current.envelopeHash) : null
    const rule = stored ? passportRuleOf(cborToJs(stored.manifest.args)) : null
    let gate: Gate | null = null
    if (rule) {
      const candidates: Candidate[] = []
      for (const r of library.feed({ type: 'passport-proof', inGroup: rootHash, limit: 1000 })) {
        const verdict = credentials.known(r.envelopeHash)
        if (!verdict) checkCredentialOf(r.envelopeHash)
        else if (verdict.kind === 'passport-proof' && verdict.status === 'verified' && verdict.proof) {
          candidates.push({ envelopeHash: r.envelopeHash, authorScheme: r.authorScheme, authorKey: r.authorKey, created: r.created, facts: verdict.proof })
        }
      }
      gate = { rule, members: admitted(rule, rootHash, candidates) }
    }
    gateMemo.set(rootHash, gate)
    return gate
  }

  /** Whether a key counts in the forum: always, unless the forum admits by proof. */
  function countsIn(gate: Gate | null, scheme: string, key: string): boolean {
    return !gate || gate.members.has(keyId(scheme, key))
  }

  /** Why you cannot act in a forum, or null when you can. */
  function refusalIn(rootHash: string | null): string | null {
    const gate = rootHash ? gateOf(rootHash) : null
    if (!gate || gate.members.has(keyId(keyring.signer.scheme, myKeyHex()))) return null
    return `this forum only counts members, and admits by ${describeRule(gate.rule)}. Publish yours into it first`
  }

  /** Who a gated forum admits depends on the letters held: work it out afresh. */
  function forgetGates(): void {
    gateMemo.clear()
  }

  return { inGroupOf, keyId, checkCredentialOf, gateOf, countsIn, refusalIn, forgetGates }
}
