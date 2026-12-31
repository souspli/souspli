import { cborToJs } from '../format/index.js'
import { describeRule, groupScope } from '../shell/credential/gate.js'
import { firstSeen, rank } from '../shell/forum/rank.js'
import { refTarget, type ThingRow } from '../shell/library/index.js'
import { sanitizeBody, sanitizeTitle } from '../shell/library/title.js'
import type { Blocking, Sight } from './blocking.js'
import type { Community } from './community.js'
import { HEX64, RETIRED_FORUMS, type CoreContext } from './deps.js'
import type { Forum } from './forum.js'
import type { Ingest } from './ingest.js'
import { invitedForum } from '../shell/chrome/forum-invitation.js'
import type { Me } from './me.js'
import type { Members } from './members.js'
import { namesakes } from './namesakes.js'
import type { Posting } from './posting.js'
import { rough } from './wording.js'

export type Joined = ReturnType<typeof createJoined>

export function createJoined(
  d: CoreContext,
  { myKeyHex }: Me,
  { inGroupOf, gateOf, countsIn, refusalIn }: Members,
  { ingestBytes, signStarter }: Ingest,
  { postToRelays, seedTarHashesFor, takeDown }: Posting,
  { communityState, joinCommunity }: Community,
  { voteFacts, moderatorsOf, verdictOn, forumFacts, isForumMachinery, forums }: Forum,
  { sight }: Blocking
) {
  const { library, seedStore, keyring, nostr, record, notifyFeedChanged } = d

  // ── The community forum, HN-style ──────────────────────────────────────────
  // Joining is ONE yes (joinForum): the relay is added, the bundled forum is
  // admitted, and the name you chose is signed. After that, posting,
  // commenting, voting and naming yourself IN THAT FORUM go straight to its
  // relays. The join was the consent, shown with its cost; asking again for
  // every comment is how a forum stays empty. Everything else keeps its own
  // press.
  //
  // These letters are signed here, from the chrome's own forms, with no
  // confirm dialog, for the reason castVote gives: the confirm exists because
  // a PROGRAM asked to publish in your name. No program is involved here; the
  // intent was the click on Submit.
  const JOINED_FORUM_SETTING = 'forum-joined'
  const JOINED_FORUMS_SETTING = 'forums-joined'
  const RETIRED_FORUMS_SETTING = RETIRED_FORUMS
  /** How long an invited forum's own letter is waited for from the relay. */
  const INVITED_WAIT_MS = 10_000
  const WORD_FILTER_SETTING = 'forum-word-filter'
  const ROUGH = 'that has words this app will not post'
  const MAX_NAME_CHARS = 32
  const RELAY_READY_MS = 8_000
  const MAX_POST_TITLE = 80 // what the chrome shows of any title (title.ts)
  const MAX_POST_TEXT = 10_000

  /** The forum being looked at: one of the joined ones. Every forum call
   *  without a hash of its own is about this one. */
  function joinedForum(): string | null {
    const v = library.getSetting(JOINED_FORUM_SETTING)
    return v && HEX64.test(v) ? v : null
  }

  /** Every forum joined here, in the order they were joined. The one being
   *  looked at is among them, also where it was joined by a version that
   *  knew of one forum only. */
  function joinedForums(): string[] {
    let list: unknown = []
    try {
      list = JSON.parse(library.getSetting(JOINED_FORUMS_SETTING) ?? '[]')
    } catch {
      /* an unreadable list is an empty one */
    }
    const roots = (Array.isArray(list) ? list : []).filter((r): r is string => typeof r === 'string' && HEX64.test(r))
    const current = joinedForum()
    return current && !roots.includes(current) ? [...roots, current] : roots
  }

  /** Join `root` and look at it. The answer undoes exactly that. */
  function enter(root: string): () => void {
    const before = { list: joinedForums(), current: joinedForum() }
    library.setSetting(JOINED_FORUMS_SETTING, JSON.stringify(before.list.includes(root) ? before.list : [...before.list, root]))
    library.setSetting(JOINED_FORUM_SETTING, root)
    // Entering a forum that was retired here is changing your mind about it.
    if (retiredForums().includes(root)) library.setSetting(RETIRED_FORUMS_SETTING, JSON.stringify(retiredForums().filter((r) => r !== root)))
    return () => {
      library.setSetting(JOINED_FORUMS_SETTING, JSON.stringify(before.list))
      library.setSetting(JOINED_FORUM_SETTING, before.current ?? '')
    }
  }

  /** Post one of OUR letters to the relays, if it belongs to a joined forum. */
  async function shareInForum(envelopeHash: string): Promise<boolean> {
    const root = inGroupOf(envelopeHash)
    if (!root || !joinedForums().includes(root)) return false
    return !(await postInForum(envelopeHash)).error
  }

  /**
   * Post one of our letters into the joined forum it is tagged for, saying how
   * it went. A letter too big for a relay event travels as a pointer, and a
   * pointer is only honest if the letter is being served: so it is served
   * first, where this host can (d.serve), and whoever fetches it learns this
   * machine's address. Callers say so before asking.
   */
  async function postInForum(envelopeHash: unknown): Promise<Record<string, unknown>> {
    if (typeof envelopeHash !== 'string' || !HEX64.test(envelopeHash)) return { error: 'bad hash' }
    const root = inGroupOf(envelopeHash)
    if (!root || !joinedForums().includes(root)) return { error: 'that is not a post in a forum you joined' }
    await relayReady()
    let r = await postToRelays(envelopeHash)
    let served = false
    if (r.error && /too large to post inline/.test(String(r.error)) && d.serve) {
      served = await d.serve(envelopeHash).catch(() => false)
      if (served) r = await postToRelays(envelopeHash)
    }
    if (r.error) {
      record({ type: 'forum-post-failed', hash: envelopeHash, reason: String(r.error) })
      return { error: String(r.error) }
    }
    // Shared means a relay TOOK it, not that it was sent to one.
    const posted = Number(r.posted ?? 0)
    if (posted === 0) return { error: 'no relay took it' }
    return { posted, inline: r.inline === true, served }
  }

  /** Cast a vote, replacing whatever you said before.
   *
   *  Signed HERE with no confirm dialog, exactly as Copy is: the confirm
   *  exists because a PROGRAM asked to publish something in your name and you
   *  must see what that is. A vote comes from a control in trusted chrome, on
   *  a thing already on your screen -- the intent was the click. Showing a
   *  dialog that says {votesOn, dir} back to you would be friction, not
   *  consent.
   *
   *  A signed thing cannot be unsaid, so changing your mind publishes a LATER
   *  vote; the library counts only each key's latest. Voting the same way
   *  twice is refused rather than making a second identical thing. */
  async function castVote(targetHash: unknown, direction: unknown): Promise<Record<string, unknown>> {
    if (typeof targetHash !== 'string' || !HEX64.test(targetHash)) return { error: 'bad hash' }
    if (direction !== 1 && direction !== -1 && direction !== 0) {
      return { error: 'a vote is +1 or -1, or 0 to take one back' }
    }
    if (!library.get(targetHash)) return { error: 'that letter is not in your library' }
    const current = library.myVote(keyring.signer.scheme, myKeyHex(), targetHash)
    if ((current?.dir ?? 0) === direction) {
      return { error: direction === 0 ? 'you have not voted on that' : 'you have already voted that way' }
    }
    // A vote on a forum post belongs to that forum too, so the forum's relay
    // carries it and a per-forum subscription would see it.
    const inGroup = inGroupOf(targetHash)
    // Not security -- nobody can stop a key signing a vote -- but a vote no
    // reader will count should not be published as though it were one.
    const refusal = refusalIn(inGroup)
    if (refusal) return { error: refusal }
    // Strictly later than your previous vote on this, in whole seconds. Only
    // the latest vote counts, and `created` is all a READER has to tell which
    // is latest: here the tie is broken by arrival order, but a relay hands
    // two votes signed in the same second to everyone else in no promised
    // order, so an upvote taken back at once could come out as the one that
    // stands. A second or two of future-dating is the cheaper lie.
    const prevCreated = current ? (library.get(current.envelopeHash)?.created ?? 0) : 0
    const created = Math.max(Math.floor(Date.now() / 1000), prevCreated + 1)
    const signed = await signStarter(
      'starter:vote',
      'vote',
      { votesOn: targetHash, dir: direction, ...(inGroup ? { inGroup } : {}) },
      created
    )
    if (!signed.envelopeHash) return { error: signed.error ?? 'could not sign the vote' }
    const shared = await shareInForum(signed.envelopeHash)
    return { ...voteFacts(targetHash), envelopeHash: signed.envelopeHash, shared }
  }

  /** Whether offensive words are folded for this person. */
  function wordFilter(): boolean {
    const v = library.getSetting(WORD_FILTER_SETTING)
    return v ? v === 'on' : d.filterWords === true
  }

  function setWordFilter(on: unknown): void {
    library.setSetting(WORD_FILTER_SETTING, on === true ? 'on' : 'off')
    notifyFeedChanged()
  }

  /** Mark what the filter folds. A name has nowhere to fold to, so the address
   *  stands in for it. Your own words are yours to see. */
  function soften<R extends Record<string, unknown>>(row: R, on: boolean): R & { filtered: boolean } {
    const text = (k: string): string | null => (typeof row[k] === 'string' ? row[k] : null)
    if (!on || row.isMe) return { ...row, filtered: false }
    return { ...row, ...(rough(text('name')) ? { name: null } : {}), filtered: rough(text('title'), text('text'), text('url')) }
  }

  function myForumName(root: string): string | null {
    return library.forumNames(root).get(`${keyring.signer.scheme}:${myKeyHex()}`) ?? null
  }

  function forumState(): Record<string, unknown> {
    const root = joinedForum()
    const facts = root ? forumFacts(root) : null
    const community = communityState()
    return {
      joined: root,
      forumName: facts && typeof facts.name === 'string' ? facts.name : null,
      name: root ? myForumName(root) : null,
      me: myKeyHex(),
      // Every forum joined here, for a switcher. `joined` is the one shown.
      forums: joinedForums().map((r) => {
        const f = forumFacts(r)
        return { root: r, name: typeof f.name === 'string' ? f.name : null, requires: f.requires ?? null }
      }),
      community,
      // Whether first run should offer the join card.
      prompt: !root && community.forumAvailable === true && d.community.mayPrompt()
    }
  }

  function cleanName(name: unknown): string | null {
    const clean = typeof name === 'string' ? sanitizeTitle(name) : null
    return clean && Array.from(clean).length <= MAX_NAME_CHARS ? clean : null
  }

  /** What you are called in the joined forum: a signed nametag tagged into it. */
  async function setForumName(name: unknown): Promise<Record<string, unknown>> {
    const root = joinedForum()
    if (!root) return { error: 'join the forum first' }
    const clean = cleanName(name)
    if (!clean) return { error: `a name is 1 to ${MAX_NAME_CHARS} characters` }
    if (d.filterWords && rough(clean)) return { error: ROUGH }
    const signed = await signStarter('starter:nametag', 'nametag', { name: clean, inGroup: root })
    if (!signed.envelopeHash) return { error: signed.error ?? 'could not sign the name' }
    await shareInForum(signed.envelopeHash)
    notifyFeedChanged()
    return forumState()
  }

  /** The one yes: relay, forum, name. */
  async function joinForum(name: unknown, invited?: unknown): Promise<Record<string, unknown>> {
    const clean = cleanName(name)
    if (!clean) return { error: `choose a name of 1 to ${MAX_NAME_CHARS} characters` }
    if (d.filterWords && rough(clean)) return { error: ROUGH }
    const joined = await joinCommunity()
    if (joined.error) return joined
    let root = typeof joined.forumHash === 'string' ? joined.forumHash : null
    if (invited !== undefined) {
      const there = await forumInvited(invited)
      if (typeof there.error === 'string') return there
      // Unless the proof is already made and counted (the desktop makes one
      // under File → Forums): then the name is all that is missing.
      if (there.requires && there.admitted !== true) {
        return { error: `this forum admits by ${String(there.requires)}, so a name is not enough to join it` }
      }
      root = there.root as string
    }
    if (!root) return { error: 'the community forum is not available in this build' }
    enter(root)
    await relayReady()
    return await setForumName(name)
  }

  /**
   * The forum an invitation points at (forum-invitation.ts), as far as it can be
   * told before joining: its name, what it asks, how many it has. The forum's
   * own letter comes from the project's relay, so following an invitation
   * connects to it; the caller says so first. Nothing is joined or posted.
   */
  async function forumInvited(invitation: unknown): Promise<Record<string, unknown>> {
    const root = invitedForum(invitation)
    if (!root) return { error: 'that is not an invitation to a forum' }
    // Asked for by hand: if it was retired here, it is not any more.
    if (retiredForums().includes(root)) library.setSetting(RETIRED_FORUMS_SETTING, JSON.stringify(retiredForums().filter((r) => r !== root)))
    if (!library.groupCurrent(root)) {
      const joined = await joinCommunity()
      if (joined.error) return joined
      await relayReady()
      // Asked for by its hash, from the beginning: the ordinary subscription
      // only reads forward from where it got to, and a forum is usually older
      // than that (always, for one that was retired here and is wanted back).
      const want = { id: `want-${root.slice(0, 16)}`, tags: { x: [root] }, since: 0 }
      nostr.subscribe(want)
      try {
        for (let waited = 0; waited < INVITED_WAIT_MS && !library.groupCurrent(root); waited += 200) await new Promise((r) => setTimeout(r, 200))
      } finally {
        nostr.unsubscribe?.(want.id)
      }
    }
    const facts = forumFacts(root)
    if (facts.error) return { error: 'that forum is not on the relay. Ask whoever invited you to post the forum to the relay again' }
    return { root, name: facts.name ?? null, purpose: facts.purpose ?? null, requires: facts.requires ?? null, members: facts.requires ? facts.provenMembers : facts.members, admitted: facts.iAmMember === true, joined: joinedForums().includes(root) }
  }

  // ── Every forum, in one list ───────────────────────────────────────────────
  // A forum is "joined" when it is on the Forum page's list, which happens by
  // following an invitation. One you STARTED is a group in your library and
  // was never joined that way; one you were written into by its keeper
  // likewise. The forums screen lists them all, so that none can only be found
  // by knowing which of two windows to open.

  /** Forums retired here (forumRetire). Their letters are turned away as they
   *  arrive (ingest.ts), or a relay that still has them would bring them back. */
  function retiredForums(): string[] {
    try {
      const list: unknown = JSON.parse(library.getSetting(RETIRED_FORUMS_SETTING) ?? '[]')
      return Array.isArray(list) ? list.filter((r): r is string => typeof r === 'string' && HEX64.test(r)) : []
    } catch {
      return []
    }
  }

  /** Every forum this library knows: the joined ones first, in the order they
   *  were joined, then the groups held and not joined. */
  function forumsKnown(): Record<string, unknown>[] {
    const showing = joinedForum()
    const joined = joinedForums()
    const held = new Map(forums().map((f) => [String(f.root), f]))
    const row = (root: string, f: Record<string, unknown> | undefined): Record<string, unknown> => {
      const facts = f ?? forumFacts(root)
      const first = library.get(root)
      return {
        root,
        name: typeof facts.name === 'string' ? facts.name : null,
        purpose: typeof facts.purpose === 'string' ? facts.purpose : null,
        requires: facts.requires ?? null,
        // A forum that admits by proof counts the proven; an ordinary one, its roster.
        members: facts.requires ? (facts.provenMembers ?? 0) : (facts.members ?? 0),
        posts: typeof facts.posts === 'number' ? facts.posts : 0,
        pending: Array.isArray(facts.pending) ? facts.pending.length : 0,
        keeperIsMe: facts.keeperIsMe === true,
        iAmModerator: facts.iAmModerator === true,
        iAmMember: facts.iAmMember === true,
        // When its first letter was signed, by that letter's own word: what
        // tells two forums of one name apart.
        created: first?.created ?? null,
        joined: joined.includes(root),
        showing: root === showing,
        myName: myForumName(root),
        // Its own letter is not here (only an invitation was followed, or it was deleted).
        missing: typeof facts.error === 'string'
      }
    }
    return [...joined.map((r) => row(r, held.get(r))), ...[...held].filter(([r]) => !joined.includes(r)).map(([r, f]) => row(r, f))]
  }

  /**
   * Put a forum you hold on the Forum page and show it: one you started, or
   * were written into. With a name, that name is signed for it; without, the
   * one you already have there stands, and you can post once you have one.
   */
  async function forumEnter(root: unknown, name?: unknown): Promise<Record<string, unknown>> {
    if (typeof root !== 'string' || !HEX64.test(root) || !library.groupCurrent(root)) return { error: 'that forum is not in your library' }
    const facts = forumFacts(root)
    if (facts.requires && facts.iAmMember !== true) return { error: `this forum admits by ${String(facts.requires)}: join it with a proof first` }
    let clean: string | null = null
    if (name !== undefined && name !== null && name !== '') {
      clean = cleanName(name)
      if (!clean) return { error: `a name is 1 to ${MAX_NAME_CHARS} characters` }
      if (d.filterWords && rough(clean)) return { error: ROUGH }
    }
    enter(root)
    notifyFeedChanged()
    return clean ? await setForumName(clean) : forumState()
  }

  /**
   * Be rid of a forum here. It leaves the Forum page; its own letter and
   * everything posted into it (posts, comments, votes, names, requests) are
   * deleted from this library; what YOU posted to relays for it is taken
   * down; and its letters are turned away if a relay offers them again.
   *
   * It cannot reach copies other people hold, and a relay may keep what
   * others posted. Following an invitation to it again brings it back.
   */
  async function forumRetire(root: unknown): Promise<Record<string, unknown>> {
    if (typeof root !== 'string' || !HEX64.test(root)) return { error: 'that is not a forum' }
    const first = library.get(root)
    if (!joinedForums().includes(root) && !(first && first.type === 'group')) return { error: 'that forum is not in your library' }
    // Everything that is this forum's: its own letter and later versions, what
    // was posted into it, and what points at any of those.
    const all = new Set<string>()
    if (first) for (const v of [first, ...library.chainHistory(first.authorKey, root)]) all.add(v.envelopeHash)
    for (const r of library.feed({ inGroup: root, limit: 1_000_000 })) all.add(r.envelopeHash)
    // Each letter is asked once what points at it; only the ones just found are asked next.
    for (let fresh = [...all]; fresh.length > 0; ) {
      const found: string[] = []
      for (const h of fresh) {
        for (const q of [{ replyTo: h }, { votesOn: h }, { attests: h }]) {
          for (const r of library.feed({ ...q, limit: 100_000 })) {
            if (all.has(r.envelopeHash)) continue
            all.add(r.envelopeHash)
            found.push(r.envelopeHash)
          }
        }
      }
      fresh = found
    }
    // Retired FIRST: nothing of it comes back in while the rest is done.
    library.setSetting(RETIRED_FORUMS_SETTING, JSON.stringify([...new Set([...retiredForums(), root])]))
    const joined = joinedForums().filter((r) => r !== root)
    library.setSetting(JOINED_FORUMS_SETTING, JSON.stringify(joined))
    if (joinedForum() === root) library.setSetting(JOINED_FORUM_SETTING, joined[0] ?? '')
    // Taken down from relays: only what you signed is yours to take down.
    const me = myKeyHex()
    let takenDown = 0
    let notTakenDown = 0
    if (nostr.status().length > 0) {
      for (const h of all) {
        const row = library.get(h)
        if (!row || row.authorScheme !== keyring.signer.scheme || row.authorKey !== me) continue
        const why = await takeDown(h).catch((e: unknown) => String(e))
        if (why) notTakenDown++
        else takenDown++
      }
    }
    // All at once: found first, since the record of which file a letter
    // arrived in goes with its row.
    const seeds = new Map<string, string[]>()
    for (const h of all) seeds.set(h, seedTarHashesFor(h))
    const removed = library.deleteMany(all)
    for (const h of removed) for (const tar of seeds.get(h) ?? []) seedStore.delete(tar)
    const deleted = removed.length
    record({ type: 'forum-retired', deleted, takenDown, notTakenDown })
    notifyFeedChanged()
    return { retired: root, deleted, takenDown, notTakenDown, offline: nostr.status().length === 0, state: forumState() }
  }

  /** Look at another of the joined forums. */
  function forumSwitch(root: unknown): Record<string, unknown> {
    if (typeof root !== 'string' || !joinedForums().includes(root)) return { error: 'that is not a forum you have joined' }
    library.setSetting(JOINED_FORUM_SETTING, root)
    notifyFeedChanged()
    return forumState()
  }

  /** Stop following a forum here. Nothing is unsaid: what you posted stays
   *  with everyone who has it, and joining again needs nothing new. */
  function forumLeave(root: unknown): Record<string, unknown> {
    const list = joinedForums()
    if (typeof root !== 'string' || !list.includes(root)) return { error: 'that is not a forum you have joined' }
    const rest = list.filter((r) => r !== root)
    library.setSetting(JOINED_FORUMS_SETTING, JSON.stringify(rest))
    if (joinedForum() === root) library.setSetting(JOINED_FORUM_SETTING, rest[0] ?? '')
    notifyFeedChanged()
    return forumState()
  }

  /** Joining adds the relay and posts to it at once, and a connection takes a
   *  moment to open. Waits for one, for a few seconds at most: what is posted
   *  to a relay that is still connecting goes nowhere. */
  async function relayReady(): Promise<void> {
    for (let waited = 0; waited < RELAY_READY_MS && !nostr.status().some((r) => r.state === 'open'); waited += 100) {
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  /**
   * What the community forum asks of someone joining, when it admits by
   * passport proof: what a proof must show, and the scope and address it must
   * be made for. Null for a forum that asks for a name only. Answerable before
   * joining. Without `invited` it is about the forum built into the app, and
   * reading that connects to nothing; with it, about the invited forum, which
   * must already be here (forumInvited brings it).
   */
  async function forumAdmission(invited?: unknown): Promise<Record<string, unknown> | null> {
    let root: string | null
    if (invited !== undefined) {
      root = invitedForum(invited)
      if (!root || !library.groupCurrent(root)) return { error: 'that forum is not here yet' }
    } else {
      const bundled = d.community.forum()
      if (!bundled) return null
      const outcome = await ingestBytes(bundled)
      root = outcome.status === 'valid' && typeof outcome.envelopeHash === 'string' ? outcome.envelopeHash : null
    }
    const gate = root ? gateOf(root) : null
    if (!root || !gate) return null
    if (gate.rule.unreadable) return { error: 'this forum has a rule this version of Souspli cannot read, so no proof can meet it' }
    return {
      root,
      requires: describeRule(gate.rule),
      scope: groupScope(root),
      address: `0x${myKeyHex()}`,
      ...(gate.rule.minAge !== undefined ? { minAge: gate.rule.minAge } : {}),
      ...(gate.rule.nationalityIn ? { nationalityIn: gate.rule.nationalityIn } : {})
    }
  }

  /**
   * The one yes, for a forum that admits by passport proof: the proof is
   * signed into a letter and checked HERE before anything leaves, then the
   * relay is added and the proof and the name are published. A proof this app
   * would not itself accept is never posted, and the forum is not joined.
   */
  async function joinForumWithProof(name: unknown, proofPackage: unknown, invited?: unknown): Promise<Record<string, unknown>> {
    const clean = cleanName(name)
    if (!clean) return { error: `choose a name of 1 to ${MAX_NAME_CHARS} characters` }
    if (d.filterWords && rough(clean)) return { error: ROUGH }
    const admission = await forumAdmission(invited)
    if (!admission) return { error: 'this forum does not admit by passport proof' }
    if (typeof admission.error === 'string') return admission
    const root = admission.root as string
    if (!proofPackage || typeof proofPackage !== 'object' || Array.isArray(proofPackage)) return { error: 'that is not a passport proof' }
    const signed = await signStarter('starter:passport-proof', 'passport-proof', { ...(proofPackage as Record<string, unknown>), inGroup: root })
    if (!signed.envelopeHash) return { error: signed.error ?? 'could not sign the proof' }
    const stored = library.load(signed.envelopeHash)
    const verdict = stored
      ? ((await d.credentials.check(signed.envelopeHash, {
          type: stored.manifest.type,
          args: cborToJs(stored.manifest.args),
          authorScheme: stored.row.authorScheme,
          authorKey: stored.row.authorKey
        })) as { status?: string; reason?: string } | null)
      : null
    if (!verdict || verdict.status !== 'verified') {
      return { error: `the proof did not pass this app's own check${verdict?.reason ? `: ${verdict.reason}` : ''}. Nothing was published` }
    }
    notifyFeedChanged()
    if (refusalIn(root)) return { error: `the proof is sound, but this forum does not admit you by it. It asks for ${String(admission.requires)}, and counts each passport once. Nothing was published` }
    const joined = await joinCommunity()
    if (joined.error) return joined
    const leave = enter(root)
    await relayReady()
    if (!(await shareInForum(signed.envelopeHash))) {
      // Nobody else can count us, so nothing we posted would count: not joined.
      // The proof is still good, and the same one can be offered again.
      leave()
      return { error: 'the proof is sound, but the relay did not take it, so the forum is not joined. Check the connection and try again' }
    }
    return await setForumName(name)
  }

  function safeHttpUrl(raw: string): URL | null {
    try {
      const u = new URL(raw.trim())
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
      if (u.username || u.password) return null
      return u
    } catch {
      return null
    }
  }

  /** What a forum item says, made safe for the chrome (title.ts, sanitizeBody).
   *  A domain is shown as the URL parser has it, so an internationalized name
   *  appears in its xn-- form rather than as a lookalike. */
  function forumItemText(
    envelopeHash: string,
    type: string
  ): { url: string | null; domain: string | null; text: string | null; about?: { hash: string; title: string | null; type: string | null; size: number | null; held: boolean } } {
    const stored = library.load(envelopeHash)
    if (!stored) return { url: null, domain: null, text: null }
    const args = cborToJs(stored.manifest.args) as Record<string, unknown>
    // What a letter says first, whatever it is: a post's text, a comment's
    // body, the line under an article's headline, a photo set's caption, a
    // memo's message.
    const raw =
      type === 'comment' ? args.body : type === 'article' ? args.deck : type === 'poster' ? args.caption : type === 'memo' ? args.message : type === 'share' ? args.note : args.text
    const text = typeof raw === 'string' ? sanitizeBody(raw) : null
    let url: string | null = null
    let domain: string | null = null
    if (type === 'post' && typeof args.url === 'string' && args.url.trim()) {
      const u = safeHttpUrl(args.url)
      if (u) {
        url = u.href
        domain = u.hostname.replace(/^www\./, '')
      }
    }
    // A letter passed on with a note: which letter, and the poster's word for
    // what it is called, is, and weighs. Shown as that; nothing is fetched.
    const aboutHash = type === 'share' ? refTarget(stored.manifest.args, 'about') : null
    if (aboutHash) {
      const size = typeof args.aboutSize === 'number' && Number.isSafeInteger(args.aboutSize) && args.aboutSize > 0 ? args.aboutSize : null
      const said = typeof args.aboutTitle === 'string' ? sanitizeTitle(args.aboutTitle) || null : null
      const kind = typeof args.aboutType === 'string' && /^[a-z0-9-]{1,64}$/.test(args.aboutType) ? args.aboutType : null
      return { url, domain, text, about: { hash: aboutHash, title: said, type: kind, size, held: library.get(aboutHash) !== null } }
    }
    return { url, domain, text }
  }

  function forumRowOut(
    row: ThingRow,
    root: string,
    names: Map<string, string>,
    shared: Set<string>,
    mods: Map<string, string>,
    votes: { voterScheme: string; voterKey: string; dir: number }[]
  ): Record<string, unknown> & { envelopeHash: string; points: number; firstSeen: number } {
    const me = myKeyHex()
    const mine = votes.find((v) => v.voterScheme === keyring.signer.scheme && v.voterKey === me)
    return {
      envelopeHash: row.envelopeHash,
      type: row.type,
      title: row.title ?? null,
      ...forumItemText(row.envelopeHash, row.type),
      points: votes.filter((v) => v.dir > 0).length,
      voted: mine ? mine.dir > 0 : false,
      authorScheme: row.authorScheme,
      authorKey: row.authorKey,
      name: names.get(`${row.authorScheme}:${row.authorKey}`) ?? null,
      nameShared: shared.has(`${row.authorScheme}:${row.authorKey}`),
      isMe: row.authorScheme === keyring.signer.scheme && row.authorKey === me,
      firstSeen: firstSeen(row.created, row.receivedAt),
      verdict: verdictOn(row.envelopeHash, root, mods)
    }
  }

  /** The front page (`top`, ranked like HN) or `new`. Stories only: replies
   *  live on the item page, and votes, names and moderation are machinery. */
  function forumFront(sort: unknown): Record<string, unknown> {
    const root = joinedForum()
    if (!root) return { error: 'join the forum first', rows: [] }
    const order = sort === 'new' ? 'new' : 'top'
    const names = library.forumNames(root)
    const shared = namesakes(names)
    const mods = moderatorsOf(root)
    const gate = gateOf(root)
    const seen = sight()
    const stories = library
      .feed({ inGroup: root, rollUp: true, limit: 500 })
      .filter((r) => r.type !== 'nametag' && !isForumMachinery(r))
      .filter((r) => countsIn(gate, r.authorScheme, r.authorKey))
      .filter((r) => !seen.gone(r))
    const tallies = library.votesOnMany(stories.map((r) => r.envelopeHash))
    const rows = stories.map((r) => ({
      ...forumRowOut(r, root, names, shared, mods, (tallies.get(r.envelopeHash) ?? []).filter((v) => countsIn(gate, v.voterScheme, v.voterKey) && !seen.blocked(v.voterScheme, v.voterKey))),
      comments: r.activity?.replies ?? 0
    }))
    const shown = rank(rows, order, Date.now()).slice(0, 100)
    // The count on a story is the number of comments its page will show. The
    // library's own count knows nothing of blocks, so with any in force the
    // threads on this page are walked instead.
    if (!seen.clear) {
      for (const r of shown) {
        if (r.comments > 0) r.comments = visibleThread(r.envelopeHash, gate, seen).filter((n) => !n.gone).length
      }
    }
    const filter = wordFilter()
    // Posts too big to travel through a relay arrive as pointers: named, and
    // not here until fetched. They are listed apart, newest first, each with
    // what its poster says it is called and weighs. Nobody has read them, so
    // nothing about them is ranked, attributed or counted.
    const waiting = library
      .offers({ inGroup: root })
      .filter((o) => !o.replyTo && o.type !== 'nametag' && o.type !== 'vote' && o.type !== 'join-request' && o.type !== 'passport-proof')
      .sort((a, b) => b.seenAt - a.seenAt)
      .slice(0, 50)
      .map((o) => ({
        envelopeHash: o.envelopeHash,
        type: o.type || 'letter',
        title: o.title && !(filter && rough(o.title)) ? o.title : null,
        size: o.size,
        state: o.state,
        reason: o.reason,
        seenAt: o.seenAt
      }))
    return { ...forumState(), sort: order, now: Date.now(), rows: shown.map((r) => soften(r, filter)), waiting }
  }

  /** The comments under a story that this person should see. One that is
   *  blocked or hidden is left out, unless somebody else answered it: then its
   *  place is kept, empty, so that the answers still hang from something. */
  function visibleThread(rootHash: string, gate: ReturnType<typeof gateOf>, seen: Sight) {
    const nodes = library
      .thread(rootHash)
      .filter((n) => n.row.type !== 'vote')
      .filter((n) => countsIn(gate, n.row.authorScheme, n.row.authorKey))
      .map((n) => ({ ...n, gone: seen.gone(n.row) }))
    // Children come after their parents, so backwards sees each child first.
    const needed = new Set<string>()
    for (const n of nodes.toReversed()) if (!n.gone || needed.has(n.row.envelopeHash)) needed.add(n.parent)
    return nodes.filter((n) => !n.gone || needed.has(n.row.envelopeHash))
  }

  /** One story and everything under it, threaded. */
  function forumItem(envelopeHash: unknown): Record<string, unknown> {
    const root = joinedForum()
    if (!root) return { error: 'join the forum first' }
    if (typeof envelopeHash !== 'string' || !HEX64.test(envelopeHash)) return { error: 'bad hash' }
    const row = library.get(envelopeHash)
    if (!row) return { error: 'that post is not in your library' }
    const seen = sight()
    const gone = seen.gone(row)
    if (gone) return { error: gone === 'blocked' ? 'You blocked whoever wrote this.' : 'You hid this post.' }
    const names = library.forumNames(root)
    const shared = namesakes(names)
    const mods = moderatorsOf(root)
    const gate = gateOf(root)
    const counted = (h: string): { voterScheme: string; voterKey: string; dir: number }[] =>
      (tallies.get(h) ?? []).filter((v) => countsIn(gate, v.voterScheme, v.voterKey) && !seen.blocked(v.voterScheme, v.voterKey))
    const nodes = visibleThread(envelopeHash, gate, seen)
    const tallies = library.votesOnMany([envelopeHash, ...nodes.map((n) => n.row.envelopeHash)])
    const filter = wordFilter()
    const story = { ...soften(forumRowOut(row, root, names, shared, mods, counted(envelopeHash)), filter), comments: nodes.filter((n) => !n.gone).length }
    const comments = nodes.map((n) => ({
      ...soften(forumRowOut(n.row, root, names, shared, mods, counted(n.row.envelopeHash)), filter),
      // Only that something was here: not who, and not what.
      ...(n.gone ? { text: null, title: null, url: null, domain: null, name: null, nameShared: false, authorKey: '', verdict: null, filtered: false } : {}),
      gone: n.gone,
      parent: n.parent,
      depth: n.depth
    }))
    return { ...forumState(), now: Date.now(), story, comments }
  }

  /** Write into the forum from the chrome's own form: a story, or a comment
   *  on a story or another comment. Signed, admitted, and posted. */
  async function forumSubmit(input: unknown): Promise<Record<string, unknown>> {
    const root = joinedForum()
    if (!root) return { error: 'join the forum first' }
    const refusal = refusalIn(root)
    if (refusal) return { error: refusal }
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')
    let signed: { envelopeHash?: string; error?: string }
    if (i.kind === 'post') {
      const title = str(i.title).trim()
      const url = str(i.url).trim()
      const text = str(i.text).trim()
      if (!sanitizeTitle(title)) return { error: 'a post needs a title' }
      if (Array.from(title).length > MAX_POST_TITLE) return { error: `a title is at most ${MAX_POST_TITLE} characters` }
      if (url && !safeHttpUrl(url)) return { error: 'a link must be an http or https address' }
      if (Array.from(text).length > MAX_POST_TEXT) return { error: `text is at most ${MAX_POST_TEXT} characters` }
      if (d.filterWords && rough(title, text, url)) return { error: ROUGH }
      signed = await signStarter('starter:post', 'post', {
        title,
        ...(url ? { url } : {}),
        ...(text ? { text } : {}),
        inGroup: root
      })
    } else if (i.kind === 'comment') {
      const replyTo = str(i.replyTo)
      const body = str(i.body).trim()
      if (!HEX64.test(replyTo) || !library.get(replyTo)) return { error: 'nothing to reply to' }
      if (inGroupOf(replyTo) !== root) return { error: 'that is not in this forum' }
      if (!sanitizeBody(body)) return { error: 'a comment needs some words' }
      if (Array.from(body).length > MAX_POST_TEXT) return { error: `a comment is at most ${MAX_POST_TEXT} characters` }
      if (d.filterWords && rough(body)) return { error: ROUGH }
      signed = await signStarter('starter:comment', 'comment', { replyTo, body, inGroup: root })
    } else {
      return { error: 'unknown kind' }
    }
    if (!signed.envelopeHash) return { error: signed.error ?? 'could not sign it' }
    const shared = await shareInForum(signed.envelopeHash)
    return { envelopeHash: signed.envelopeHash, shared }
  }

  /** Take back a post or comment of your own: off the relays, then out of this
   *  library. In that order, so that if a relay cannot be reached it is still
   *  here to try again with. Whoever already received it keeps it. */
  async function forumDelete(envelopeHash: unknown): Promise<Record<string, unknown>> {
    const root = joinedForum()
    if (!root) return { error: 'join the forum first' }
    const row = typeof envelopeHash === 'string' && HEX64.test(envelopeHash) ? library.get(envelopeHash) : null
    if (!row) return { error: 'that letter is not in your library' }
    if (row.authorScheme !== keyring.signer.scheme || row.authorKey !== myKeyHex()) return { error: 'that is not yours to delete' }
    if ((row.type !== 'post' && row.type !== 'comment') || inGroupOf(row.envelopeHash) !== root) return { error: 'that is not a post in this forum' }
    if (nostr.status().length === 0) return { error: 'Not deleted: no relay is connected' }
    const why = await takeDown(row.envelopeHash)
    if (why) return { error: `Not deleted: ${why}` }
    const seeds = seedTarHashesFor(row.envelopeHash)
    library.delete(row.envelopeHash)
    for (const tar of seeds) seedStore.delete(tar)
    notifyFeedChanged()
    return { deleted: row.envelopeHash }
  }

  /** The link a held forum post carries, or null. Read from the post itself,
   *  never from an address the interface hands over. */
  function forumLink(envelopeHash: unknown): string | null {
    if (typeof envelopeHash !== 'string' || !HEX64.test(envelopeHash)) return null
    const row = library.get(envelopeHash)
    if (!row || row.type !== 'post') return null
    return forumItemText(envelopeHash, 'post').url
  }

  return { castVote, wordFilter, setWordFilter, forumState, setForumName, joinForum, forumAdmission, joinForumWithProof, forumInvited, forumSwitch, forumLeave, forumsKnown, forumEnter, forumRetire, postInForum, joinedForums, forumFront, forumItem, forumSubmit, forumDelete, forumLink }
}
