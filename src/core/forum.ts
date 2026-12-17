import { cborToJs } from '../format/index.js'
import { describeRule, groupScope } from '../shell/credential/gate.js'
import { refTarget, type ThingRow } from '../shell/library/index.js'
import { HEX64, type CoreContext } from './deps.js'
import type { Me } from './me.js'
import type { Members } from './members.js'

// ── Any forum: who is in it, what is in it, and what the votes say ───────────

export type Forum = ReturnType<typeof createForum>

export function createForum(
  { library, keyring }: CoreContext,
  { myTribe, myKeyHex }: Me,
  { inGroupOf, gateOf, countsIn }: Members
) {
  /** Vote counts for a thing, split by whether the voter is someone you
   *  reached through your own vouches.
   *
   *  BOTH numbers, always, because they answer different questions. The raw
   *  count is what everyone sees and is free to manufacture -- a thousand
   *  keys cost nothing. The tribe count is what it is worth TO YOU, and
   *  cannot be manufactured without first getting inside your vouches. */
  function voteFacts(targetHash: string, tribe = myTribe()): Record<string, unknown> {
    // In a forum that admits by proof, a vote from outside it is not a vote.
    const forum = inGroupOf(targetHash)
    const gate = forum ? gateOf(forum) : null
    const rows = library.votesOn(targetHash).filter((v) => countsIn(gate, v.voterScheme, v.voterKey))
    let up = 0
    let down = 0
    let tribeUp = 0
    let tribeDown = 0
    for (const v of rows) {
      const inTribe = tribe.has(`${v.voterScheme}:${v.voterKey}`)
      if (v.dir > 0) {
        up++
        if (inTribe) tribeUp++
      } else if (v.dir < 0) {
        down++
        if (inTribe) tribeDown++
      } // 0 is a withdrawn vote: it counts for nothing
    }
    const mine = library.myVote(keyring.signer.scheme, myKeyHex(), targetHash)
    return {
      up,
      down,
      score: up - down,
      tribeUp,
      tribeDown,
      tribeScore: tribeUp - tribeDown,
      // Whether YOUR key has voted, and which way -- so the control can show
      // its state rather than inviting you to vote twice.
      mine: mine ? mine.dir : 0
    }
  }

  /** The whole conversation under a thing, each entry with its parent, its
   *  depth, and what the votes on it are worth to you. */
  function threadFor(rootHash: unknown): Record<string, unknown> {
    if (typeof rootHash !== 'string' || !HEX64.test(rootHash)) return { rows: [] }
    const tribe = myTribe()
    const rows = library.thread(rootHash).map((n) => ({
      ...n.row,
      parent: n.parent,
      depth: n.depth,
      authorHops: tribe.get(`${n.row.authorScheme}:${n.row.authorKey}`)?.hops ?? null,
      votes: voteFacts(n.row.envelopeHash, tribe)
    }))
    return { rows, count: rows.length }
  }

  /** The moderators a forum's CURRENT roster names, lowercased for comparison.
   *
   *  Read from the roster you hold, which is the whole of a moderator's
   *  authority here: hold no group and nobody moderates anything for you, and
   *  a later revision that drops someone ends their reach the moment you have
   *  it. Being named is the keeper's claim, not the moderator's consent. */
  function moderatorsOf(rootHash: string): Map<string, string> {
    const out = new Map<string, string>()
    const current = library.groupCurrent(rootHash)
    if (!current) return out
    for (const m of library.groupMembers(current.envelopeHash)) {
      if (/^mod(erator)?$/i.test(m.role.trim())) out.set(`${m.scheme}:${m.key.toLowerCase()}`, m.name)
    }
    return out
  }

  /** A moderator's verdict on a thing, if one of this forum's moderators has
   *  published an attestation about it.
   *
   *  Nothing is ever deleted or hidden from you: a verdict is one signed
   *  opinion by a named key, and the shell folds the post behind a line that
   *  says WHO and WHY, with the post still one click away. Disagreeing has to
   *  stay possible -- that is the difference between a forum and a memory
   *  hole. */
  function verdictOn(targetHash: string, rootHash: string, mods = moderatorsOf(rootHash)): Record<string, unknown> | null {
    if (mods.size === 0) return null
    for (const row of library.attestationsOn(targetHash)) {
      const id = `${row.authorScheme}:${row.authorKey.toLowerCase()}`
      if (!mods.has(id)) continue
      const stored = library.load(row.envelopeHash)
      if (!stored) continue
      const args = cborToJs(stored.manifest.args) as Record<string, unknown>
      // The verdict must name the same forum, or a moderator of one group
      // would be moderating every group they touch.
      if (refTarget(stored.manifest.args, 'inGroup') !== rootHash) continue
      const verdict = typeof args.verdict === 'string' ? args.verdict.trim().toLowerCase() : ''
      if (verdict !== 'hide' && verdict !== 'endorse') continue
      return {
        verdict,
        by: row.authorKey,
        byName: mods.get(id) || library.petname(row.authorScheme, row.authorKey)?.name || '',
        why: typeof args.statement === 'string' ? args.statement : '',
        envelopeHash: row.envelopeHash
      }
    }
    return null
  }

  /** Everything about a forum: what it calls itself, who keeps it, who
   *  moderates, and who has asked to get in. */
  function forumFacts(rootHash: unknown): Record<string, unknown> {
    if (typeof rootHash !== 'string' || !HEX64.test(rootHash)) return { error: 'bad hash' }
    const current = library.groupCurrent(rootHash)
    if (!current) return { error: 'no group by that hash in your library' }
    const stored = library.load(current.envelopeHash)
    const args = stored ? (cborToJs(stored.manifest.args) as { name?: unknown; purpose?: unknown }) : {}
    const members = library.groupMembers(current.envelopeHash)
    const roster = new Set(members.map((m) => `${m.scheme}:${m.key.toLowerCase()}`))
    const me = `${keyring.signer.scheme}:${myKeyHex()}`
    // A request is pending while its author is not on the roster. Once the
    // keeper writes them in, the request stops being pending without anyone
    // having to mark it -- the roster IS the answer.
    const pending = library
      .feed({ type: 'join-request', inGroup: rootHash, limit: 200 })
      .filter((r) => !roster.has(`${r.authorScheme}:${r.authorKey.toLowerCase()}`))
      .map((r) => ({
        envelopeHash: r.envelopeHash,
        authorKey: r.authorKey,
        authorScheme: r.authorScheme,
        petname: library.petname(r.authorScheme, r.authorKey)?.name ?? null
      }))
    const mods = moderatorsOf(rootHash)
    const gate = gateOf(rootHash)
    return {
      // A forum that admits by proof: the rule in words, how many it admits,
      // and what a proof for it must be made with. Null for an ordinary group.
      requires: gate ? describeRule(gate.rule) : null,
      provenMembers: gate ? gate.members.size : null,
      proofScope: gate ? groupScope(rootHash) : null,
      myAddress: `0x${myKeyHex()}`,
      root: rootHash,
      current: current.envelopeHash,
      keeper: current.authorKey,
      keeperIsMe: current.authorKey === myKeyHex(),
      name: typeof args.name === 'string' ? args.name : '',
      purpose: typeof args.purpose === 'string' ? args.purpose : '',
      members: members.length,
      moderators: [...mods.entries()].map(([id, name]) => ({ key: id.split(':')[1] ?? '', name })),
      iAmModerator: mods.has(me),
      // In a forum that admits by proof, the roster names roles (who
      // moderates), and membership is the proof.
      iAmMember: gate ? gate.members.has(me) : roster.has(me),
      pending
    }
  }

  /** Things that live in a forum without being posts in it.
   *
   *  All three carry `inGroup` because they have to travel with the forum, and
   *  none of them is something anyone came to read: a vote is activity, a join
   *  request is addressed to the keeper, and a verdict is the moderation
   *  machinery itself. Listing them would let a busy thread's own bookkeeping
   *  outrank the thread.
   *
   *  A verdict counts here whoever signed it. A stranger's "hide this" is not
   *  a forum post either -- it is a moderation attempt that no reader honours,
   *  and it belongs in the same bin as the ones that work. */
  function isForumMachinery(row: ThingRow): boolean {
    if (row.type === 'vote' || row.type === 'join-request') return true
    // A proof posted into a forum is how its author gets in, not something to read.
    if (row.type === 'passport-proof') return true
    if (row.type !== 'attestation') return false
    const stored = library.load(row.envelopeHash)
    if (!stored) return false
    const args = cborToJs(stored.manifest.args) as Record<string, unknown>
    return typeof args.verdict === 'string' && refTarget(stored.manifest.args, 'inGroup') !== null
  }

  /** A forum's posts, ranked.
   *
   *  Ordered by TRIBE score first, then the raw score, then recency -- and
   *  both numbers travel with every row, because an ordering nobody can
   *  explain is worse than no ordering at all. When your tribe is empty every
   *  tribe score is 0 and this silently degrades to raw popularity, which is
   *  exactly the manufacturable ranking, so `tribeEmpty` says so and the
   *  chrome must repeat it rather than let a new reader assume otherwise. */
  function forumListing(rootHash: unknown): Record<string, unknown> {
    if (typeof rootHash !== 'string' || !HEX64.test(rootHash)) return { error: 'bad hash' }
    const tribe = myTribe()
    const mods = moderatorsOf(rootHash)
    const gate = gateOf(rootHash)
    const rows = library
      .forumPosts(rootHash)
      .filter((r) => !isForumMachinery(r))
      .filter((r) => countsIn(gate, r.authorScheme, r.authorKey))
      // A reply belongs under the post it answers, not on the front page.
      // Replies carry `inGroup` so they stay with their forum when they
      // travel -- which is right, and is also why they have to be folded
      // here rather than left to arrive as posts of their own.
      //
      // Scoped to targets actually HELD, exactly as the feed's roll-up is: a
      // reply to something you do not have is the only copy you have of that
      // conversation, and dropping it would hide it completely.
      .filter((r) => {
        const answers = refTarget(library.load(r.envelopeHash)?.manifest.args ?? null)
        return answers === null || library.get(answers) === null
      })
      .map((r) => {
        const votes = voteFacts(r.envelopeHash, tribe) as Record<string, number>
        return {
          ...r,
          authorHops: tribe.get(`${r.authorScheme}:${r.authorKey}`)?.hops ?? null,
          votes,
          replies: library.countRefsTo(r.envelopeHash),
          verdict: verdictOn(r.envelopeHash, rootHash, mods)
        }
      })
    // Offers rank beside posts. A vote points at a HASH, so it counts whether
    // or not you hold the thing -- which means a large post with votes from
    // your tribe rises to the top and asks to be fetched, instead of sitting
    // invisible at the bottom because nobody has pulled it yet.
    //
    // Everything on an offer row except the votes is the poster's claim: the
    // type, the forum, and that it exists at all. There is no author until it
    // is fetched, and the chrome must not invent one.
    for (const o of library.offers({ inGroup: rootHash })) {
      rows.push({
        envelopeHash: o.envelopeHash,
        authorScheme: '',
        authorKey: '',
        type: o.type || 'thing',
        progHash: '',
        manifestHash: '',
        receivedAt: o.seenAt,
        created: 0,
        path: null,
        seq: null,
        sealed: false,
        read: false,
        isFork: false,
        offered: true,
        offerState: o.state,
        offerReason: o.reason,
        offerTransferId: o.transferId,
        offerTitle: o.title,
        locator: o.locator,
        poster: o.poster,
        relayUrl: o.relayUrl,
        authorHops: null,
        votes: voteFacts(o.envelopeHash, tribe) as Record<string, number>,
        replies: library.countRefsTo(o.envelopeHash),
        verdict: verdictOn(o.envelopeHash, rootHash, mods)
      } as unknown as (typeof rows)[number])
    }
    rows.sort((a, b) => {
      const at = (a.votes as Record<string, number>).tribeScore ?? 0
      const bt = (b.votes as Record<string, number>).tribeScore ?? 0
      if (at !== bt) return bt - at
      const ar = (a.votes as Record<string, number>).score ?? 0
      const br = (b.votes as Record<string, number>).score ?? 0
      if (ar !== br) return br - ar
      return b.receivedAt - a.receivedAt
    })
    return { rows, tribeEmpty: tribe.size === 0 }
  }

  /** How many letters a forum's listing would show, replies included. */
  function forumPostCount(rootHash: string): number {
    const gate = gateOf(rootHash)
    return library
      .forumPosts(rootHash, 1000)
      .filter((r) => !isForumMachinery(r))
      .filter((r) => countsIn(gate, r.authorScheme, r.authorKey)).length
  }

  /** Groups in this library that could be read as forums: every group whose
   *  current version you hold. */
  function forums(): Record<string, unknown>[] {
    const seen = new Set<string>()
    const out: Record<string, unknown>[] = []
    for (const row of library.feed({ type: 'group', limit: 200 })) {
      // The feed already collapses a chain to its current version, so `path`
      // is the root for a later version and the row IS the root otherwise.
      const root = row.path ?? row.envelopeHash
      if (seen.has(root)) continue
      seen.add(root)
      const facts = forumFacts(root)
      // Counted the way the forum's own listing counts: votes, join requests
      // and proofs are how a forum works, not things posted in it, and in a
      // forum that admits by proof only members' letters count at all.
      if (!facts.error) out.push({ ...facts, posts: forumPostCount(root) })
    }
    return out
  }

  return { voteFacts, threadFor, moderatorsOf, verdictOn, forumFacts, isForumMachinery, forumListing, forums }
}
