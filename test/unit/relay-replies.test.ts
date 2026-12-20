import { afterEach, describe, expect, it } from 'vitest'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { buildDeletionEvent, buildThingEvent, DELETION_KIND, summarizeThingEvent, THING_KIND } from '../../src/shell/nostr/event'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { NostrService } from '../../src/shell/nostr/index'
import { whyNot } from '../../src/shell/nostr/why-not'
import { startRelay, type TestRelay } from '../shell/relay-server'

// What a relay says about what we sent it, and what it lists as ours. A relay
// is a stranger: its answer is reported as given, its silence is not taken for
// a yes, and what it lists is checked to be really signed by the key asked for.

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex')
const H = 'ab'.repeat(32)

const open: { relay: TestRelay; nostr: NostrService }[] = []
afterEach(async () => {
  for (const { relay, nostr } of open.splice(0)) {
    nostr.destroy()
    await relay.close()
  }
})

async function connected(n = 1): Promise<{ relays: TestRelay[]; nostr: NostrService }> {
  const nostr = new NostrService()
  const relays: TestRelay[] = []
  for (let i = 0; i < n; i++) {
    const relay = await startRelay()
    relays.push(relay)
    open.push({ relay, nostr })
    nostr.connect(relay.url)
  }
  for (let i = 0; i < 200 && nostr.status().some((s) => s.state !== 'open'); i++) await new Promise((r) => setTimeout(r, 25))
  expect(nostr.status().every((s) => s.state === 'open')).toBe(true)
  return { relays, nostr }
}

const letter = (priv: Uint8Array, envelopeHash = H) =>
  buildThingEvent({ envelopeHash, type: 'memo', bundle: new Uint8Array([1, 2, 3]), createdAt: 1_800_000_000 }, priv)

describe('summarizeThingEvent', () => {
  const priv = secp256k1.utils.randomSecretKey()

  it('describes an inline event and a pointer without unpacking either', async () => {
    const inline = await letter(priv)
    expect(summarizeThingEvent(inline)).toEqual({
      eventId: inline.id,
      pubkey: hex(schnorr.getPublicKey(priv)),
      createdAt: 1_800_000_000,
      envelopeHash: H,
      type: 'memo',
      pointer: false,
      bytes: 3
    })
    const pointer = await buildThingEvent({ envelopeHash: H, type: 'article', fetchLocator: 'magnet:?xt=urn:btih:00', createdAt: 5 }, priv)
    expect(summarizeThingEvent(pointer)).toMatchObject({ pointer: true, bytes: 0, type: 'article' })
  })

  it('is nothing for an event that is not really a signed letter event', async () => {
    const ev = await letter(priv)
    expect(summarizeThingEvent({ ...ev, created_at: ev.created_at + 1 }), 'the id no longer matches').toBeNull()
    expect(summarizeThingEvent({ ...ev, sig: 'f'.repeat(128) })).toBeNull()
    expect(summarizeThingEvent({ ...ev, pubkey: hex(schnorr.getPublicKey(secp256k1.utils.randomSecretKey())) })).toBeNull()
    expect(summarizeThingEvent(await buildDeletionEvent([ev.id], priv, 6)), 'another kind').toBeNull()
    expect(summarizeThingEvent(null)).toBeNull()
    expect(summarizeThingEvent('EVENT')).toBeNull()
  })
})

describe('buildDeletionEvent', () => {
  it('is a signed kind 5 naming the events, with no content', async () => {
    const priv = secp256k1.utils.randomSecretKey()
    const ev = await buildDeletionEvent([H, 'cd'.repeat(32)], priv, 1_800_000_000)
    expect(ev.kind).toBe(DELETION_KIND)
    expect(ev.kind).not.toBe(THING_KIND)
    expect(ev.tags).toEqual([['e', H], ['e', 'cd'.repeat(32)]])
    expect(ev.content).toBe('')
    expect(schnorr.verify(Buffer.from(ev.sig, 'hex'), Buffer.from(ev.id, 'hex'), Buffer.from(ev.pubkey, 'hex'))).toBe(true)
  })
})

describe('publishAndWait', () => {
  const priv = secp256k1.utils.randomSecretKey()

  it('reports each relay’s own answer, relay by relay', async () => {
    const { relays, nostr } = await connected(2)
    relays[1]!.answer = { refuse: 'blocked: not here' }
    const replies = await nostr.publishAndWait(await letter(priv))
    expect(replies).toEqual([
      { url: relays[0]!.url, outcome: 'accepted', message: '' },
      { url: relays[1]!.url, outcome: 'refused', message: 'blocked: not here' }
    ])
  })

  it('takes a NOTICE while an answer is awaited to be the answer, and it is not a yes', async () => {
    const { relays, nostr } = await connected()
    relays[0]!.answer = { notice: 'message too large or not text' }
    expect(await nostr.publishAndWait(await letter(priv))).toEqual([{ url: relays[0]!.url, outcome: 'refused', message: 'message too large or not text' }])
  })

  it('does not take silence for acceptance', async () => {
    const { relays, nostr } = await connected()
    relays[0]!.answer = 'silent'
    expect(await nostr.publishAndWait(await letter(priv), undefined, 300)).toEqual([{ url: relays[0]!.url, outcome: 'no-answer', message: '' }])
  })

  it('bounds and cleans what the relay wrote', async () => {
    const { relays, nostr } = await connected()
    relays[0]!.answer = { refuse: `no\u0007\u001b[31m ${'x'.repeat(500)}` }
    const [reply] = await nostr.publishAndWait(await letter(priv))
    expect(reply!.message.length).toBe(200)
    expect(reply!.message).not.toMatch(/[\u0000-\u001f]/)
  })

  it('can ask one relay only, and says so when that relay is not on the list', async () => {
    const { relays, nostr } = await connected(2)
    const ev = await letter(priv)
    expect((await nostr.publishAndWait(ev, relays[1]!.url)).map((r) => r.url)).toEqual([relays[1]!.url])
    expect(relays[0]!.received).toEqual([])
    expect(await nostr.publishAndWait(ev, 'ws://127.0.0.1:1')).toEqual([])
  })
})

describe('listBy', () => {
  it('lists the events one key posted, and never another key’s', async () => {
    const { relays, nostr } = await connected()
    const mine = secp256k1.utils.randomSecretKey()
    const theirs = secp256k1.utils.randomSecretKey()
    const a = await letter(mine)
    const b = await letter(theirs, 'cd'.repeat(32))
    await nostr.publishAndWait(a)
    await nostr.publishAndWait(b)
    const [listing] = await nostr.listBy(hex(schnorr.getPublicKey(mine)))
    expect(listing!.error).toBeNull()
    expect(listing!.events.map((e) => e.eventId)).toEqual([a.id])

    // Asked about one letter, it says only that.
    const other = await letter(mine, 'ef'.repeat(32))
    await nostr.publishAndWait(other)
    expect((await nostr.listBy(hex(schnorr.getPublicKey(mine)), undefined, 'ef'.repeat(32)))[0]!.events.map((e) => e.eventId)).toEqual([other.id])
    await nostr.publishAndWait(await buildDeletionEvent([other.id], mine, 9))

    // Taken down by the key that posted it; the other key's request does nothing.
    expect((await nostr.publishAndWait(await buildDeletionEvent([a.id], theirs, 9)))[0]).toMatchObject({ outcome: 'accepted', message: 'deleted: 0' })
    expect((await nostr.publishAndWait(await buildDeletionEvent([a.id], mine, 9)))[0]).toMatchObject({ outcome: 'accepted', message: 'deleted: 1' })
    expect((await nostr.listBy(hex(schnorr.getPublicKey(mine))))[0]!.events).toEqual([])
    expect(relays[0]!.received.map((e) => e.id)).toEqual([b.id])
  })
})

describe('why a relay will not connect', () => {
  it('names an address nothing answers at', async () => {
    const relay = await startRelay()
    const url = relay.url
    await relay.close()
    expect(await whyNot(url)).toMatch(/^Nothing is listening at 127\.0\.0\.1 on port \d+\. The relay may be down\.$/)
  })

  it('names a name that does not exist', async () => {
    expect(await whyNot('wss://relay.no-such-name.invalid/x')).toMatch(/^There is no such name as relay\.no-such-name\.invalid\./)
  })

  it('says when something answers that is not a relay', async () => {
    const server = createServer((_req, res) => res.writeHead(404).end())
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      expect(await whyNot(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)).toMatch(/^Something answers at 127\.0\.0\.1, but it did not accept a relay connection\./)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('does not choke on something that is not an address', async () => {
    expect(await whyNot('not a url')).toBe('That is not an address.')
  })
})
