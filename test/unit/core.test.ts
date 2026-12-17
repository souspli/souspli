import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schnorr } from '@noble/curves/secp256k1.js'
import { afterEach, describe, expect, it } from 'vitest'
import { createCore, type Core, type CoreEvent } from '../../src/core/index.js'
import { admitBundle, parseBundle, toHex, type AdmissionResult } from '../../src/format/index.js'
import { CasStore, EphemeralStore } from '../../src/main/store.js'
import { Library } from '../../src/shell/library/index.js'
import { parseThingEvent, MAX_INLINE_BUNDLE, type NostrEvent } from '../../src/shell/nostr/event.js'
import type { RelayReply } from '../../src/shell/nostr/index.js'
import { SUGGESTED_RELAY, welcomeForumBundle } from '../../src/shell/welcome/community.js'
import { ethAddress, ethSigner } from '../format/helpers.js'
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

  add(n: number): Person {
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
            if (this.relayUp) await this.deliver(event, url, person)
          }
          return replies
        }
      },
      credentials: { covers: () => false, known: () => null, check: async () => null },
      community: { relay: () => SUGGESTED_RELAY, forum: () => welcomeForumBundle(), mayPrompt: () => true },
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
