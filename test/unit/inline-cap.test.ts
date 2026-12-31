import { describe, expect, it } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { buildThingEvent, inlineCap, parseThingEvent, MAX_INLINE_BUNDLE, MAX_INLINE_PROOF_BUNDLE } from '../../src/shell/nostr/event'

// How much a letter may weigh and still travel whole in an event depends on
// its type: the two that carry passport proofs get room for six of them, and
// nothing else does.

describe('the inline cap, by type', () => {
  const key = schnorr.utils.randomSecretKey()
  const event = (type: string, size: number) =>
    buildThingEvent({ envelopeHash: 'ab'.repeat(32), type, bundle: new Uint8Array(size).fill(7), createdAt: 1_800_000_000 }, key)

  it('is larger for proof letters and ballot votes, and for nothing else', () => {
    expect(inlineCap('passport-proof')).toBe(MAX_INLINE_PROOF_BUNDLE)
    expect(inlineCap('ballot-vote')).toBe(MAX_INLINE_PROOF_BUNDLE)
    for (const t of ['article', 'comment', 'vote', 'sealed', 'passport', 'ballot', '']) expect(inlineCap(t), t).toBe(MAX_INLINE_BUNDLE)
    expect(MAX_INLINE_PROOF_BUNDLE).toBeGreaterThan(MAX_INLINE_BUNDLE)
  })

  it('lets a received event carry as much as its type may, and no more', async () => {
    const over = MAX_INLINE_BUNDLE + 1
    expect(parseThingEvent(await event('article', over), MAX_INLINE_BUNDLE)).toEqual({ error: 'inline bundle over the size cap' })
    expect(parseThingEvent(await event('passport-proof', over), MAX_INLINE_BUNDLE)).toMatchObject({ type: 'passport-proof' })
    expect(parseThingEvent(await event('ballot-vote', MAX_INLINE_PROOF_BUNDLE), MAX_INLINE_BUNDLE)).toMatchObject({ type: 'ballot-vote' })
    expect(parseThingEvent(await event('ballot-vote', MAX_INLINE_PROOF_BUNDLE + 3), MAX_INLINE_BUNDLE)).toEqual({ error: 'inline bundle over the size cap' })
  })
})

// A pointer says how much its letter weighs, so that a reader can decide
// whether to fetch it before contacting anybody.
describe('the size a pointer states', () => {
  const key = schnorr.utils.randomSecretKey()
  const pointer = (size?: number) =>
    buildThingEvent({ envelopeHash: 'ab'.repeat(32), type: 'article', fetchLocator: `magnet:?xt=urn:btih:${'c'.repeat(40)}`, ...(size === undefined ? {} : { size }), createdAt: 1_800_000_000 }, key)
  const sizeOf = async (ev: Awaited<ReturnType<typeof pointer>>): Promise<unknown> => (parseThingEvent(ev, MAX_INLINE_BUNDLE) as { size?: unknown }).size

  it('travels as a tag and is read back', async () => {
    const ev = await pointer(5_000_000_000)
    expect(ev.tags).toContainEqual(['thing-size', '5000000000'])
    expect(await sizeOf(ev)).toBe(5_000_000_000)
  })

  it('is absent when not given, or not a whole positive number', async () => {
    expect(await sizeOf(await pointer())).toBeNull()
    for (const bad of [0, -5, 1.5, Number.NaN]) expect((await pointer(bad)).tags.some((t) => t[0] === 'thing-size'), String(bad)).toBe(false)
  })

  it('is not put on an event that carries the letter itself', async () => {
    const ev = await buildThingEvent({ envelopeHash: 'ab'.repeat(32), type: 'post', bundle: new Uint8Array(10), size: 10, createdAt: 1_800_000_000 }, key)
    expect(ev.tags.some((t) => t[0] === 'thing-size')).toBe(false)
  })
})
