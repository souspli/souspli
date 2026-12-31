import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schnorr } from '@noble/curves/secp256k1.js'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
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
import { forumInvitation, invitedForum } from '../../src/shell/chrome/forum-invitation.js'
import { gatedGroupBundle, gatedGroupRoot } from '../shell/gated-group.js'
import { buildBundle } from '../shell/helpers.js'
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

  /** What each letter is being served at, for whoever posts a pointer to it. */
  magnets = new Map<string, string>()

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
      magnetFor: (h) => this.magnets.get(h) ?? null,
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

  it('finds a letter’s original file without reading every file it holds', async () => {
    const [ada] = start()
    await ada.core.joinForum('Ada')
    const posts: string[] = []
    for (const title of ['One', 'Two', 'Three', 'Four']) posts.push(String((await ada.core.forumSubmit({ kind: 'post', title })).envelopeHash))
    const reads = vi.spyOn(CasStore.prototype, 'readAll')
    try {
      // Admitted by this version: listed as it arrived, so one read, its own.
      const out = ada.core.exportThing(posts[0]!)
      expect('tar' in out).toBe(true)
      expect(reads).toHaveBeenCalledTimes(1)

      // A library from before the list: the first lookup reads every file once
      // and lists them all; after that each lookup reads its own and no more.
      const db = (ada.library as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db
      db.prepare('DELETE FROM bundle_tars').run()
      db.prepare("DELETE FROM meta WHERE k = 'flag:bundle-tars-indexed-v1'").run()
      reads.mockClear()
      expect(ada.core.seedTarHashesFor(posts[1]!)).toHaveLength(1)
      const all = reads.mock.calls.length
      expect(all).toBeGreaterThan(4) // the posts, and the name and forum letters beside them
      reads.mockClear()
      for (const h of posts) expect(ada.core.seedTarHashesFor(h)).toHaveLength(1)
      expect('tar' in ada.core.exportThing(posts[3]!)).toBe(true)
      expect(reads).toHaveBeenCalledTimes(1) // the export's own
      // One it does not hold is a miss, not another pass over everything.
      expect(ada.core.seedTarHashesFor('e'.repeat(64))).toEqual([])
      expect(reads).toHaveBeenCalledTimes(1)
    } finally {
      reads.mockRestore()
    }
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

// More than one forum: reached by invitation, joined side by side, one shown
// at a time. Person 3 is the keeper of both extra forums (test/shell/gated-group.ts).
describe('the core, with more than one forum', () => {
  const FX = join(__dirname, '..', 'passport-fixtures', 'a')
  const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FX, name), 'utf8'))
  let world: World | undefined
  let backend: Awaited<ReturnType<typeof openBackend>>
  beforeAll(async () => {
    process.env.CRS_PATH = '/nonexistent/souspli-test-crs'
    backend = await openBackend()
  }, 60_000)
  afterAll(async () => {
    await backend?.close()
  })
  afterEach(() => {
    world?.close()
    world = undefined
  })

  const openForum = (): Promise<Uint8Array> =>
    buildBundle(ethSigner(new Uint8Array(32).fill(3)), {
      type: 'group',
      program: new TextEncoder().encode('<!doctype html><p>open forum fixture</p>'),
      created: 1_794_000_001,
      args: new Map<string, unknown>([['name', 'Gardeners'], ['purpose', 'Things that grow'], ['members', []]])
    })

  /** Alice and Bob, and a keeper who has put both forums on the relay. */
  const start = async (): Promise<{ alice: Person; bob: Person; gardeners: string; antipodeans: string }> => {
    const w = (world = new World())
    const pins: ProofPins = { ...shippedPins, roots: [{ name: 'fixture registry', root: fixture('pins.json').registryRoot as string }] }
    const verdicts = new Map<string, { kind: string; status: string; proof?: never; reason?: string }>()
    w.credentials = {
      covers: (type) => type === 'passport-proof',
      known: (h) => verdicts.get(h) ?? null,
      check: async (h, r) => {
        const result: { kind: string; status: string; proof?: never; reason?: string } = verdicts.get(h) ?? (await verifyProofPackage(r.args, pins, r.authorScheme === 'eth-eip191' ? `0x${r.authorKey}` : null, Date.now(), backend).then((v) => (v.status === 'verified' ? { kind: 'passport-proof', status: 'verified', proof: v.facts as never } : { kind: 'passport-proof', status: v.status, reason: v.reason })))
        verdicts.set(h, result)
        return result
      }
    }
    const [alice, bob, keeper] = [w.add(1), w.add(2), w.add(3)]
    await keeper.core.joinForum('Keeper')
    const roots: string[] = []
    for (const bundle of [await openForum(), await gatedGroupBundle()]) {
      const got = await keeper.core.ingestBytes(bundle)
      roots.push(String(got.envelopeHash))
      expect((await keeper.core.postToRelays(got.envelopeHash)).posted).toBe(1)
    }
    return { alice: alice!, bob: bob!, gardeners: roots[0]!, antipodeans: roots[1]! }
  }
  const forumsOf = (p: Person): { root: string; name: string | null }[] => p.core.forumState().forums as { root: string; name: string | null }[]

  it('reads an invitation, and nothing that is not one', () => {
    const root = 'ab'.repeat(32)
    expect(forumInvitation(root)).toBe(`https://souspli.org/f#${root}`)
    expect(invitedForum(forumInvitation(root))).toBe(root)
    expect(invitedForum(`  ${root}\n`)).toBe(root)
    for (const bad of ['', 'https://souspli.org/f#abc', `https://example.org/f#${root}`, `${root}00`, 7, null]) expect(invitedForum(bad)).toBeNull()
  })

  it('follows an invitation, joins beside the first forum, and keeps the two apart', async () => {
    const { alice, bob, gardeners } = await start()
    await alice.core.joinForum('Alice')
    const coffee = alice.core.forumState().joined as string
    expect(await alice.core.forumInvited(forumInvitation(gardeners))).toEqual({ root: gardeners, name: 'Gardeners', purpose: 'Things that grow', requires: null, members: 0, admitted: false, joined: false })
    expect(alice.core.forumState().joined).toBe(coffee) // looking is not joining

    expect(await alice.core.joinForum('Alice G', forumInvitation(gardeners))).toMatchObject({ joined: gardeners, forumName: 'Gardeners', name: 'Alice G' })
    expect(forumsOf(alice)).toEqual([expect.objectContaining({ root: coffee }), { root: gardeners, name: 'Gardeners', requires: null }])
    await alice.core.forumSubmit({ kind: 'post', title: 'Tomatoes', text: 'Too many.' })
    expect(front(alice).map((r) => r.title)).toEqual(['Tomatoes'])

    // The same person under another name in the other forum, and its posts stay there.
    expect(alice.core.forumSwitch(coffee)).toMatchObject({ joined: coffee, name: 'Alice' })
    expect(front(alice)).toEqual([])
    await alice.core.forumSubmit({ kind: 'post', title: 'Hello all', text: 'In the first forum.' })
    expect(front(alice).map((r) => r.title)).toEqual(['Hello all'])

    // Someone in the second forum only sees its post and not the other.
    await bob.core.joinForum('Bob', gardeners)
    expect(front(bob).map((r) => [r.title, r.name])).toEqual([['Tomatoes', 'Alice G']])
    expect(forumsOf(bob)).toEqual([{ root: gardeners, name: 'Gardeners', requires: null }])

    // What she posts while looking at one forum still reaches the relay for the other she joined.
    expect(alice.core.forumSwitch('cd'.repeat(32)).error).toMatch(/not a forum you have joined/)
    expect(alice.core.forumLeave(coffee)).toMatchObject({ joined: gardeners })
    expect(forumsOf(alice).map((f) => f.root)).toEqual([gardeners])
    expect(alice.core.forumLeave(gardeners)).toMatchObject({ joined: null, forums: [] })
  })

  it('will not join by name a forum that admits by proof, and joins it with one', async () => {
    const { alice, antipodeans } = await start()
    await alice.core.joinForum('Alice')
    const coffee = alice.core.forumState().joined as string
    expect(await alice.core.forumInvited(antipodeans)).toMatchObject({ root: antipodeans, requires: expect.stringMatching(/18/), members: 0, joined: false })
    expect((await alice.core.joinForum('Alice', antipodeans)).error).toMatch(/admits by .*a name is not enough/)
    expect(alice.core.forumState().joined).toBe(coffee)
    expect(await alice.core.forumAdmission(antipodeans)).toMatchObject({ root: antipodeans, scope: `souspli:group:${antipodeans}`, minAge: 18 })
    expect(await alice.core.joinForumWithProof('Alice', fixture('group-alice.json'), antipodeans)).toMatchObject({ joined: antipodeans, name: 'Alice' })
    expect(forumsOf(alice).map((f) => f.root)).toEqual([coffee, antipodeans])
    expect(await alice.core.forumInvited(antipodeans)).toMatchObject({ members: 1, joined: true })
    // Once the proof is counted the name is all that is missing: having left,
    // she comes back by name (the desktop, where the proof is made elsewhere).
    alice.core.forumLeave(antipodeans)
    expect(await alice.core.forumInvited(antipodeans)).toMatchObject({ admitted: true, joined: false })
    expect(await alice.core.joinForum('Al', antipodeans)).toMatchObject({ name: 'Al' })
    expect(alice.core.forumState().joined).toBe(antipodeans)
  }, 120_000)

  it('stays where it was when the relay does not take the proof for a second forum', async () => {
    const { alice, antipodeans } = await start()
    await alice.core.joinForum('Alice')
    const coffee = alice.core.forumState().joined as string
    world!.relayUp = false
    expect((await alice.core.joinForumWithProof('Alice', fixture('group-alice.json'), antipodeans)).error).toMatch(/the relay did not take it/)
    expect(alice.core.forumState()).toMatchObject({ joined: coffee })
    expect(forumsOf(alice).map((f) => f.root)).toEqual([coffee])
  }, 120_000)

  it('says so when an invitation leads to a forum the relay does not have', async () => {
    const { alice } = await start()
    expect((await alice.core.forumInvited('not an invitation')).error).toBe('that is not an invitation to a forum')
    expect((await alice.core.forumInvited(forumInvitation('ef'.repeat(32)))).error).toMatch(/not on the relay/)
    expect(alice.core.forumState().joined).toBeNull()
  }, 30_000)

  it('counts a forum joined by a version that knew of one forum only', async () => {
    const { alice } = await start()
    await alice.core.joinForum('Alice')
    const coffee = alice.core.forumState().joined as string
    alice.library.setSetting('forums-joined', '')
    expect(forumsOf(alice).map((f) => f.root)).toEqual([coffee])
  })
})

describe('posting a letter too big to carry', () => {
  it('names its size and where to fetch it, without bringing it into memory', async () => {
    const w = new World()
    try {
      const ada = w.add(1)
      ada.core.addRelay('wss://relay.example')
      const film = new Uint8Array(200_000)
      for (let i = 0; i < film.length; i++) film[i] = (i * 31 + (i >> 7)) & 0xff
      const tar = await buildBundle(ethSigner(new Uint8Array(32).fill(9)), { type: 'article', program: new TextEncoder().encode('<p>film</p>'), attachments: { film } })
      const hash = String((await ada.core.ingestBytes(tar)).envelopeHash)

      // Not being served: there is nothing honest to point at.
      expect(String((await ada.core.postToRelays(hash)).error)).toMatch(/start seeding/)

      w.magnets.set(hash, `magnet:?xt=urn:btih:${'a'.repeat(40)}`)
      const reads = vi.spyOn(CasStore.prototype, 'readAll')
      let read: string[] = []
      const sent = await ada.core.postToRelays(hash).finally(() => {
        read = reads.mock.calls.map((c) => String(c[0]))
        reads.mockRestore()
      })
      expect(sent).toMatchObject({ posted: 1, inline: false })
      const event = w.posted.at(-1)!
      expect(event.tags.find((t) => t[0] === 'thing-size')?.[1]).toBe(String(tar.length))
      expect(event.tags.some((t) => t[1]?.startsWith('magnet:'))).toBe(true)
      expect(event.content).toBe('')
      // The size came from the store, not from the bytes: the bundle was not read.
      const tarHash = createHash('sha256').update(tar).digest('hex')
      expect(ada.core.seedTarHashesFor(hash)).toEqual([tarHash])
      expect(read).not.toContain(tarHash)
      // (And it is read when it must be: exporting it reads exactly that.)
      const again = vi.spyOn(CasStore.prototype, 'readAll')
      ada.core.exportThing(hash)
      expect(again.mock.calls.map((c) => String(c[0]))).toContain(tarHash)
      again.mockRestore()
    } finally {
      w.close()
    }
  })
})
