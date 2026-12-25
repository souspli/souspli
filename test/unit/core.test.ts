import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schnorr } from '@noble/curves/secp256k1.js'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createCore, type Core, type CoreEvent } from '../../src/core/index.js'
import type { CoreDeps } from '../../src/core/deps.js'
import { admitBundle, cborToJs, parseBundle, toHex, unsealerFromKey, type AdmissionResult } from '../../src/format/index.js'
import { CasStore, EphemeralStore } from '../../src/main/store.js'
import { Library } from '../../src/shell/library/index.js'
import { DELETION_KIND, parseThingEvent, summarizeThingEvent, MAX_INLINE_BUNDLE, type NostrEvent } from '../../src/shell/nostr/event.js'
import type { RelayReply } from '../../src/shell/nostr/index.js'
import { SUGGESTED_RELAY, welcomeForumBundle } from '../../src/shell/welcome/community.js'
import { openBackend } from '../../src/shell/credential/bb.js'
import { verifyProofPackage, type ProofPins } from '../../src/shell/credential/proof.js'
import shippedPins from '../../src/shell/credential/pins.json'
import { ethAddress, ethSigner } from '../format/helpers.js'
import { gatedGroupBundle, gatedGroupRoot } from '../shell/gated-group.js'
import { openNodeSqlite } from './node-sqlite.js'

// The whole of src/core with no Electron anywhere: the position a phone is in.
// Two people, each with a library of their own, and a relay between them that
// does nothing but hand every event to everyone else -- so what one of them
// sees of the other went through signing, posting, parsing and admission.

interface Person {
  core: Core
  library: Library
  address: string
  events: CoreEvent[]
  changes: number
}

class World {
  readonly dir = mkdtempSync(join(tmpdir(), 'core-'))
  readonly people: Person[] = []
  posted: NostrEvent[] = []
  relayUp = true
  /** A relay that says yes to a deletion and keeps the letter. */
  relayLies = false

  /** The forum built into the app, when not the real one, for everyone made after this is set. */
  forum: Uint8Array | null = null
  /** A checker of passport proofs, shared by everyone made after this is set. */
  credentials: CoreDeps['credentials'] | null = null

  /** Who reports go to, for everyone made after this is set. */
  reportTo: { scheme: string; key: string; encKey: string }[] = []

  add(n: number, filterWords = false): Person {
    const secret = new Uint8Array(32).fill(n)
    const nostrSecret = new Uint8Array(32).fill(n + 100)
    const dir = join(this.dir, String(n))
    const library = new Library({ db: openNodeSqlite(':memory:'), blobs: new CasStore(dir), sealed: new EphemeralStore() })
    const connected = new Set<string>()
    const person: Person = { core: null as unknown as Core, library, address: toHex(ethAddress(secret)), events: [], changes: 0 }
    person.core = createCore({
      library,
      seedStore: new CasStore(join(dir, 'seeds')),
      keyring: {
        signer: ethSigner(secret),
        unsealer: { unwrap: () => null },
        identity: { address: ethAddress(secret), nostrPubkey: schnorr.getPublicKey(nostrSecret) },
        nostrSecret
      },
      admission: {
        async admit(raw): Promise<AdmissionResult> {
          try {
            return admitBundle(parseBundle(raw))
          } catch (e) {
            return { status: 'invalid', reason: (e as Error).message }
          }
        }
      },
      nostr: {
        status: () => [...connected].map((url) => ({ url, state: 'open' as const, error: null, received: 0, refused: 0 })),
        connect: (url) => void connected.add(url),
        subscribe: () => undefined,
        publishAndWait: async (event) => {
          const replies: RelayReply[] = []
          for (const url of connected) {
            replies.push({ url, outcome: this.relayUp ? 'accepted' : 'refused', message: '' })
            if (!this.relayUp) continue
            if (event.kind === DELETION_KIND) {
              const ids = event.tags.map((t) => t[1])
              if (!this.relayLies) this.posted = this.posted.filter((e) => e.pubkey !== event.pubkey || !ids.includes(e.id))
            } else await this.deliver(event, url, person)
          }
          return replies
        },
        listBy: async (pubkey, _ms, letter) =>
          [...connected].map((url) => ({
            url,
            error: this.relayUp ? null : 'not connected',
            events: this.relayUp ? this.posted.filter((e) => e.pubkey === pubkey).map((e) => summarizeThingEvent(e)!).filter((e) => e.envelopeHash === letter) : []
          }))
      },
      credentials: this.credentials ?? { covers: () => false, known: () => null, check: async () => null },
      community: { relay: () => SUGGESTED_RELAY, forum: () => this.forum ?? welcomeForumBundle(), mayPrompt: () => true },
      filterWords,
      reportTo: this.reportTo,
      magnetFor: () => null,
      followable: () => false,
      owedOfferArrived: () => undefined,
      changed: () => void person.changes++,
      record: (e) => void person.events.push(e)
    })
    this.people.push(person)
    return person
  }

  async deliver(event: NostrEvent, url: string, from: Person): Promise<void> {
    this.posted.push(event)
    const parsed = parseThingEvent(event, MAX_INLINE_BUNDLE)
    if ('error' in parsed) throw new Error(`the relay was handed something that does not parse: ${parsed.error}`)
    for (const p of this.people) if (p !== from) await p.core.onRelayThing(parsed, url)
  }

  close(): void {
    for (const p of this.people) p.library.close()
    rmSync(this.dir, { recursive: true, force: true })
  }
}

type Row = { envelopeHash: string; title: string | null; name: string | null; points: number; voted: boolean; comments: number; isMe: boolean }
const front = (p: Person): Row[] => p.core.forumFront('new').rows as Row[]

describe('the core, with no desktop around it', () => {
  let world: World
  const start = (): [Person, Person] => {
    world = new World()
    return [world.add(1), world.add(2)]
  }
  afterEach(() => world.close())

  it('offers the community, and is not in it until asked', () => {
    const [ada] = start()
    expect(ada.core.forumState()).toMatchObject({ joined: null, prompt: true, community: { forumAvailable: true, relayAdded: false } })
    expect(ada.library.relays()).toEqual([])
    expect(ada.core.forumFront('top')).toMatchObject({ error: 'join the forum first' })
  })

  it('two people talk: join, post, comment, vote, take the vote back', async () => {
    const [ada, bob] = start()
    expect(await ada.core.joinForum('Ada')).toMatchObject({ name: 'Ada', prompt: false })
    expect(await bob.core.joinForum('Bob')).toMatchObject({ name: 'Bob' })

    const post = await ada.core.forumSubmit({ kind: 'post', title: 'Hello', url: 'https://www.example.org/a', text: 'first' })
    expect(post).toMatchObject({ shared: true })
    const h = String(post.envelopeHash)
    const changes = bob.changes
    expect(front(bob)).toMatchObject([{ envelopeHash: h, title: 'Hello', domain: 'example.org', points: 0, comments: 0, isMe: false }])
    expect(bob.core.forumLink(h)).toBe('https://www.example.org/a')

    const said = await bob.core.forumSubmit({ kind: 'comment', replyTo: h, body: 'welcome' })
    expect(said).toMatchObject({ shared: true })
    expect(bob.changes).toBeGreaterThan(changes)
    expect(ada.core.forumItem(h)).toMatchObject({ story: { comments: 1 }, comments: [{ text: 'welcome', name: 'Bob', parent: h }] })

    expect(await bob.core.castVote(h, 1)).toMatchObject({ score: 1, mine: 1, shared: true })
    expect(front(ada)).toMatchObject([{ points: 1, voted: false }])
    expect(front(bob)).toMatchObject([{ points: 1, voted: true }])
    expect(await bob.core.castVote(h, 1)).toEqual({ error: 'you have already voted that way' })
    expect(await bob.core.castVote(h, 0)).toMatchObject({ score: 0, mine: 0 })
    expect(front(ada)).toMatchObject([{ points: 0 }])
    expect(ada.events).toEqual([])
    expect(bob.events).toEqual([])
  })

  it('blocks someone: their words and votes go, the answers to them stay, and it can be undone', async () => {
    const [ada, bob] = start()
    const eve = world.add(3)
    for (const [p, name] of [[ada, 'Ada'], [bob, 'Bob'], [eve, 'Eve']] as const) await p.core.joinForum(name)
    const post = async (p: Person, input: Record<string, unknown>): Promise<string> => String((await p.core.forumSubmit(input)).envelopeHash)
    const h = await post(ada, { kind: 'post', title: 'Hello' })
    const spam = await post(eve, { kind: 'post', title: 'Buy this' })
    const answered = await post(eve, { kind: 'comment', replyTo: h, body: 'rude' })
    await post(eve, { kind: 'comment', replyTo: h, body: 'ignored' })
    const answer = await post(bob, { kind: 'comment', replyTo: answered, body: 'be kind' })
    await eve.core.castVote(h, 1)
    const posted = world.posted.length
    const titles = (p: Person): (string | null)[] => front(p).map((r) => r.title).sort()
    const comments = ada.core.forumItem(h).comments
    expect(front(ada).find((r) => r.envelopeHash === h)).toMatchObject({ points: 1, comments: 3 })

    expect(ada.core.blockAuthor(answered, 'Eve')).toEqual({ blocked: eve.address })
    expect(front(ada)).toMatchObject([{ envelopeHash: h, points: 0, comments: 1 }])
    const item = ada.core.forumItem(h)
    expect(item).toMatchObject({
      story: { comments: 1, points: 0 },
      comments: [
        { envelopeHash: answered, gone: 'blocked', text: null, name: null, authorKey: '' },
        { envelopeHash: answer, gone: null, text: 'be kind', parent: answered }
      ]
    })
    expect(JSON.stringify(item)).not.toContain(eve.address)
    expect(ada.core.forumItem(spam)).toEqual({ error: 'You blocked whoever wrote this.' })
    // Nobody was told, and nobody else is affected.
    expect(world.posted).toHaveLength(posted)
    expect(titles(bob)).toEqual(['Buy this', 'Hello'])
    // What she writes from now on, too.
    await post(eve, { kind: 'post', title: 'Again' })
    expect(titles(ada)).toEqual(['Hello'])

    expect(ada.core.blockList()).toMatchObject({ authors: [{ key: eve.address, name: 'Eve' }], hiddenLetters: 0 })
    const { scheme, key } = ada.library.blockedAuthors()[0]!
    ada.core.unblockAuthor(scheme, key)
    expect(titles(ada)).toEqual(['Again', 'Buy this', 'Hello'])
    expect(ada.core.forumItem(h).comments).toEqual(comments)
  })

  it('says when two people go by one name, until one of them changes it', async () => {
    const [ada, bob] = start()
    const eve = world.add(3)
    for (const [p, name] of [[ada, 'Ada'], [bob, 'Bob'], [eve, 'b0b ']] as const) {
      await p.core.joinForum(name)
      await p.core.forumSubmit({ kind: 'post', title: `by ${name.trim()}` })
    }
    const shared = (p: Person): Record<string, boolean> =>
      Object.fromEntries((p.core.forumFront('new').rows as { title: string; nameShared: boolean }[]).map((r) => [r.title, r.nameShared]))
    for (const p of world.people) expect(shared(p)).toEqual({ 'by Ada': false, 'by Bob': true, 'by b0b': true })
    // Blocking one does not make the other's name say who they are.
    ada.core.blockAuthor(front(ada).find((r) => r.title === 'by b0b')!.envelopeHash, 'b0b')
    expect(shared(ada)).toEqual({ 'by Ada': false, 'by Bob': true })
    await eve.core.setForumName('Eve')
    expect(shared(bob)).toEqual({ 'by Ada': false, 'by Bob': false, 'by b0b': false })
  })

  it('folds offensive words where the filter is on, and will not post them there', async () => {
    const [ada, bob] = start()
    const phone = world.add(3, true)
    await ada.core.joinForum('Ada')
    await bob.core.joinForum('F4ggot')
    expect(await phone.core.joinForum('Kike')).toEqual({ error: 'that has words this app will not post' })
    expect(phone.core.forumState().joined).toBeNull()
    await phone.core.joinForum('Phone')
    const h = String((await ada.core.forumSubmit({ kind: 'post', title: 'Hello', text: 'damn fine' })).envelopeHash)
    const bad = String((await bob.core.forumSubmit({ kind: 'comment', replyTo: h, body: 'Kill yourself.' })).envelopeHash)
    const comment = (p: Person): unknown => (p.core.forumItem(h).comments as unknown[])[0]

    // Folded, not dropped: the words are there for whoever asks.
    expect(front(phone)).toMatchObject([{ title: 'Hello', name: 'Ada', filtered: false, comments: 1 }])
    expect(comment(phone)).toMatchObject({ envelopeHash: bad, filtered: true, text: 'Kill yourself.', name: null, authorKey: bob.address })
    // Off unless asked for, and never applied to your own words.
    expect(comment(ada)).toMatchObject({ filtered: false, name: 'F4ggot' })
    for (const p of [ada, bob]) p.core.setWordFilter(true)
    expect(comment(ada)).toMatchObject({ filtered: true, name: null })
    expect(comment(bob)).toMatchObject({ filtered: false, name: 'F4ggot' })

    const posted = world.posted.length
    for (const on of [true, false]) {
      phone.core.setWordFilter(on)
      expect(phone.core.wordFilter()).toBe(on)
      expect(comment(phone)).toMatchObject({ filtered: on })
      for (const input of [{ kind: 'post', title: 'cunt' }, { kind: 'post', title: 'a', text: 'kys' }, { kind: 'comment', replyTo: h, body: 'kys' }])
        expect(await phone.core.forumSubmit(input)).toEqual({ error: 'that has words this app will not post' })
      expect(await phone.core.setForumName('kys')).toEqual({ error: 'that has words this app will not post' })
    }
    expect(world.posted).toHaveLength(posted)
  })

  it('hides one letter and nothing else by its author', async () => {
    const [ada, bob] = start()
    await ada.core.joinForum('Ada')
    await bob.core.joinForum('Bob')
    const bad = String((await bob.core.forumSubmit({ kind: 'post', title: 'Bad' })).envelopeHash)
    await bob.core.forumSubmit({ kind: 'post', title: 'Good' })
    expect(ada.core.hideLetter(bad)).toEqual({ hidden: bad })
    expect(front(ada)).toMatchObject([{ title: 'Good' }])
    expect(ada.core.forumItem(bad)).toEqual({ error: 'You hid this post.' })
    ada.core.showHiddenLetters()
    expect(front(ada)).toHaveLength(2)
    expect(bob.core.blockAuthor(bad, 'me')).toEqual({ error: 'that is you' })
    expect(ada.core.blockAuthor('f'.repeat(64), '')).toEqual({ error: 'that letter is not in your library' })
    expect(ada.core.hideLetter("' OR 1=1")).toEqual({ error: 'that letter is not in your library' })
  })

  it('deletes your own post from the relay and from here, and says so only when it is gone', async () => {
    const [ada, bob] = start()
    await ada.core.joinForum('Ada')
    await bob.core.joinForum('Bob')
    const post = async (p: Person, input: Record<string, unknown>): Promise<string> => String((await p.core.forumSubmit(input)).envelopeHash)
    const h = await post(ada, { kind: 'post', title: 'Regret' })
    const keep = await post(ada, { kind: 'post', title: 'Keep' })
    const reply = await post(bob, { kind: 'comment', replyTo: keep, body: 'hm' })
    const onRelay = (x: string): boolean => world.posted.some((e) => summarizeThingEvent(e)?.envelopeHash === x)

    expect(await bob.core.forumDelete(h)).toEqual({ error: 'that is not yours to delete' })
    expect(await ada.core.forumDelete(reply)).toEqual({ error: 'that is not yours to delete' })
    expect(await ada.core.forumDelete('f'.repeat(64))).toEqual({ error: 'that letter is not in your library' })
    expect(await ada.core.forumDelete(ada.core.forumState().joined)).toHaveProperty('error')

    // A relay that is away, or that only says it did: still here to try again.
    world.relayUp = false
    expect(String((await ada.core.forumDelete(h)).error)).toMatch(/^Not deleted: .*not connected$/)
    world.relayUp = true
    world.relayLies = true
    expect(String((await ada.core.forumDelete(h)).error)).toMatch(/^Not deleted: .*may still have it$/)
    expect(front(ada)).toHaveLength(2)
    world.relayLies = false

    expect(await ada.core.forumDelete(h)).toEqual({ deleted: h })
    expect(onRelay(h)).toBe(false)
    expect([onRelay(keep), onRelay(reply)]).toEqual([true, true])
    expect(front(ada)).toMatchObject([{ title: 'Keep', comments: 1 }])
    expect(ada.core.seedTarHashesFor(h)).toEqual([])
    // Bob had it already, and still does.
    expect(front(bob)).toHaveLength(2)

    // One that never reached a relay needs nothing taken down.
    world.relayUp = false
    const unsent = await post(ada, { kind: 'comment', replyTo: keep, body: 'draft' })
    world.relayUp = true
    expect(await ada.core.forumDelete(unsent)).toEqual({ deleted: unsent })
  })

  it('reports a post in a letter only its readers can open, that does not say who sent it', async () => {
    world = new World()
    // Two people handle reports. Neither is in this world: only their keys are.
    const [sean, helper] = [new Uint8Array(32).fill(71), new Uint8Array(32).fill(72)]
    world.reportTo = [sean, helper].map((k, i) => ({ scheme: 'eth-eip191', key: String(i).repeat(40), encKey: toHex(schnorr.getPublicKey(k)) }))
    const [ada, bob] = [world.add(1), world.add(2)]
    await ada.core.joinForum('Ada')
    await bob.core.joinForum('Bob')
    const h = String((await bob.core.forumSubmit({ kind: 'post', title: 'Buy my coins' })).envelopeHash)
    const before = world.posted.length
    const held = ada.library.count()

    expect(await ada.core.forumReport(h, 'Spam or a scam', ' third time today ')).toEqual({ sent: true, readers: 2 })
    expect(world.posted).toHaveLength(before + 1)
    const event = world.posted.at(-1)!
    // Under a key made for this one event, and nothing in it names anybody.
    expect(world.people.map((p) => toHex(schnorr.getPublicKey(new Uint8Array(32).fill(world.people.indexOf(p) + 101))))).not.toContain(event.pubkey)
    expect(JSON.stringify(event)).not.toContain(h)
    expect(JSON.stringify(event)).not.toContain(ada.address)
    // Nothing of it is kept by whoever sent it.
    expect(ada.library.count()).toBe(held)

    const parsed = parseThingEvent(event, MAX_INLINE_BUNDLE)
    if ('error' in parsed || !parsed.bundle) throw new Error('the report did not travel whole')
    for (const reader of [sean, helper]) {
      const opened = admitBundle(parseBundle(parsed.bundle), { unsealer: unsealerFromKey(reader) })
      if (opened.status !== 'valid') throw new Error(`a reader could not open it: ${opened.status}`)
      expect(opened.sealed).toBe(true)
      expect(toHex(opened.envelope.author.k)).toBe(ada.address)
      expect(opened.manifest.type).toBe('comment')
      expect(cborToJs(opened.manifest.args)).toEqual({ body: 'Report: Spam or a scam\n\nthird time today', replyTo: h })
      // The post itself came along, and is the one that was reported.
      const enclosed = opened.attachments.get('enclosed.thing')!
      const inside = admitBundle(parseBundle(enclosed))
      expect(inside.status === 'valid' && toHex(inside.envelopeHash)).toBe(h)
    }
    // Anybody else has only ciphertext.
    expect(admitBundle(parseBundle(parsed.bundle), { unsealer: unsealerFromKey(new Uint8Array(32).fill(9)) }).status).not.toBe('valid')

    expect(await ada.core.forumReport(h, ' ', '')).toEqual({ error: 'a report needs a reason' })
    expect(await ada.core.forumReport('f'.repeat(64), 'Spam', '')).toEqual({ error: 'that letter is not in your library' })
    expect(await ada.core.forumReport(h, 'Spam', 'x'.repeat(1001))).toHaveProperty('error')
    world.relayUp = false
    expect(String((await ada.core.forumReport(h, 'Spam', '')).error)).toMatch(/^Not sent/)
    world.relayUp = true
    // An app that names nobody sends nothing.
    world.reportTo = []
    expect(await world.add(3).core.forumReport(h, 'Spam', '')).toEqual({ error: 'this app has nobody to send a report to' })
  })

  it('keeps a post the relay refused, and says it was not shared', async () => {
    const [ada] = start()
    await ada.core.joinForum('Ada')
    world.relayUp = false
    expect(await ada.core.forumSubmit({ kind: 'post', title: 'Kept' })).toMatchObject({ shared: false })
    expect(front(ada)).toMatchObject([{ title: 'Kept' }])
    expect(ada.events).toContainEqual(expect.objectContaining({ type: 'relay-post-not-accepted' }))
  })

  it('refuses a letter that is not the one that was asked for, and keeps nothing', async () => {
    const [ada] = start()
    await ada.core.joinForum('Ada')
    const { envelopeHash } = await ada.core.forumSubmit({ kind: 'post', title: 'One' })
    const out = ada.core.exportThing(String(envelopeHash))
    if ('error' in out) throw new Error(out.error)
    const bob = world.add(3) // after the post, so no relay has brought it
    expect(await bob.core.ingestBytes(out.tar, 'f'.repeat(64))).toMatchObject({ status: 'invalid' })
    expect(bob.library.count()).toBe(0)
    expect(await bob.core.ingestBytes(out.tar, String(envelopeHash))).toMatchObject({ status: 'valid', duplicate: false })
  })

  it('refuses what the forms should not send', async () => {
    const [ada] = start()
    await ada.core.joinForum('Ada')
    expect(await ada.core.forumSubmit({ kind: 'post', title: ' ' })).toEqual({ error: 'a post needs a title' })
    expect(await ada.core.forumSubmit({ kind: 'post', title: 'x', url: 'javascript:alert(1)' })).toEqual({ error: 'a link must be an http or https address' })
    expect(await ada.core.forumSubmit({ kind: 'comment', replyTo: 'f'.repeat(64), body: 'x' })).toEqual({ error: 'nothing to reply to' })
  })
})

// A forum that admits by passport proof, joined the way a phone does it: the
// proof is handed over already made (test/passport-fixtures, real proofs from
// a made-up passport) and checked by the real verifier before anything is posted.
describe('the core, in a forum that admits by passport proof', () => {
  const FX = join(__dirname, '..', 'passport-fixtures', 'a')
  const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FX, name), 'utf8'))
  let world: World
  let backend: Awaited<ReturnType<typeof openBackend>>
  let checks = 0

  beforeAll(async () => {
    process.env.CRS_PATH = '/nonexistent/souspli-test-crs'
    backend = await openBackend()
  }, 60_000)
  afterAll(async () => {
    await backend?.close()
  })
  afterEach(() => world.close())

  const start = async (): Promise<[Person, Person]> => {
    world = new World()
    world.forum = await gatedGroupBundle()
    const pins: ProofPins = { ...shippedPins, roots: [{ name: 'fixture registry', root: fixture('pins.json').registryRoot as string }] }
    const verdicts = new Map<string, { kind: string; status: string; proof?: never; reason?: string }>()
    world.credentials = {
      covers: (type) => type === 'passport-proof',
      known: (h) => verdicts.get(h) ?? null,
      check: async (h, r) => {
        const known = verdicts.get(h)
        if (known) return known
        checks++
        const address = r.authorScheme === 'eth-eip191' ? `0x${r.authorKey}` : null
        const result = await verifyProofPackage(r.args, pins, address, Date.now(), backend)
        const verdict = result.status === 'verified' ? { kind: 'passport-proof', status: 'verified', proof: result.facts as never } : { kind: 'passport-proof', status: result.status, reason: result.reason }
        verdicts.set(h, verdict)
        return verdict
      }
    }
    return [world.add(1), world.add(2)]
  }

  it('says what the forum asks, before joining, and for whom a proof must be made', async () => {
    const [alice] = await start()
    const root = await gatedGroupRoot()
    expect(await alice.core.forumAdmission()).toEqual({
      root,
      requires: expect.stringMatching(/18/),
      scope: `souspli:group:${root}`,
      address: `0x${alice.address}`,
      minAge: 18,
      nationalityIn: ['AUS', 'NZL']
    })
    expect(alice.core.forumState().joined).toBeNull()
    expect(world.posted).toHaveLength(0)
  })

  it('says a forum that asks for a name only asks for no proof', async () => {
    world = new World()
    expect(await world.add(1).core.forumAdmission()).toBeNull()
    expect(await world.people[0]!.core.joinForumWithProof('Alice', fixture('group-alice.json'))).toEqual({ error: 'this forum does not admit by passport proof' })
  })

  it('joins with a proof: the proof and the name are published, and others count her', async () => {
    const [alice, bob] = await start()
    const root = await gatedGroupRoot()
    const joined = await alice.core.joinForumWithProof('Alice', fixture('group-alice.json'))
    expect(joined.error).toBeUndefined()
    expect(joined).toMatchObject({ joined: root, name: 'Alice' })
    expect(world.posted).toHaveLength(2)
    void bob
    // What she posts counts: she is a member by her own reckoning.
    expect((await alice.core.forumSubmit({ kind: 'post', title: 'Kia ora', text: 'From the far side.' })).error).toBeUndefined()
    expect(front(alice)).toMatchObject([{ title: 'Kia ora', name: 'Alice', isMe: true }])
    expect(alice.core.forumFacts(root)).toMatchObject({ provenMembers: 1, iAmMember: true })
  }, 120_000)

  it('publishes nothing and joins nothing when the proof is somebody else\u2019s', async () => {
    const [, bob] = await start()
    const r = await bob.core.joinForumWithProof('Bob', fixture('group-alice.json'))
    expect(r.error).toMatch(/did not pass this app's own check: the proofs are bound to a different key.*Nothing was published/)
    expect(world.posted).toHaveLength(0)
    expect(bob.core.forumState().joined).toBeNull()
    expect(bob.library.relays()).toEqual([])
  }, 120_000)

  it('publishes nothing when the proof is sound but was made for something else', async () => {
    const [alice] = await start()
    // Her own proof, for the scope "souspli:test": valid, and no ticket to this forum.
    const r = await alice.core.joinForumWithProof('Alice', fixture('alice.json'))
    expect(r.error).toMatch(/this forum does not admit you by it.*Nothing was published/)
    expect(world.posted).toHaveLength(0)
    expect(alice.core.forumState().joined).toBeNull()
  }, 120_000)

  it('is not joined when the relay does not take the proof, and the same proof works once it does', async () => {
    const [alice] = await start()
    world.relayUp = false
    const r = await alice.core.joinForumWithProof('Alice', fixture('group-alice.json'))
    expect(r.error).toMatch(/the relay did not take it, so the forum is not joined/)
    expect(alice.core.forumState().joined).toBeNull()
    world.relayUp = true
    expect(await alice.core.joinForumWithProof('Alice', fixture('group-alice.json'))).toMatchObject({ joined: await gatedGroupRoot(), name: 'Alice' })
  }, 120_000)

  it('refuses a name it would refuse anywhere, before looking at the proof', async () => {
    const [alice] = await start()
    const before = checks
    expect((await alice.core.joinForumWithProof('', fixture('group-alice.json'))).error).toMatch(/choose a name/)
    expect((await alice.core.joinForumWithProof('Alice', 'nonsense')).error).toBe('that is not a passport proof')
    expect(checks).toBe(before)
  })
})
