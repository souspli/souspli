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
