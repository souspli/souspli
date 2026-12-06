import { describe, it, expect } from 'vitest'
import { secp256k1, schnorr } from '@noble/curves/secp256k1.js'
import { ethSigner, ethAddress } from './helpers.js'
import {
  admitBundle,
  parseBundle,
  parseTar,
  buildBundle,
  buildSealedBundle,
  resealBundle,
  unsealerFromKey,
  toHex
} from '../../src/format/index.js'

// resealBundle is how a sealed thing is handed on (§7, "re-invitation"): a
// recipient wraps the author's own signed envelope for somebody new. The new
// reader must admit the AUTHOR's thing -- same hash, same signature -- and
// nobody else must be able to open the copy.

describe('resealBundle', () => {
  const author = secp256k1.utils.randomSecretKey()
  const bob = secp256k1.utils.randomSecretKey() // the first recipient, who forwards
  const dave = secp256k1.utils.randomSecretKey() // who it is forwarded to
  const eve = secp256k1.utils.randomSecretKey()
  const pub = (k: Uint8Array): Uint8Array => schnorr.getPublicKey(k)
  const program = new TextEncoder().encode('<!doctype html><p>for your eyes only</p>')
  const img = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7])

  const original = (): Promise<Uint8Array> =>
    buildSealedBundle(ethSigner(author), [pub(bob)], {
      program,
      type: 'memo',
      args: new Map([['subject', 'the plan']]),
      attachments: new Map([['pic.png', { bytes: img, mime: 'image/png' }]]),
      enc: { e: 'nostr-x-only', ek: pub(author) }
    })

  it('the new recipient admits the author’s own letter: same hash, same signer, same content', async () => {
    const tar = await original()
    const first = admitBundle(parseBundle(tar), { unsealer: unsealerFromKey(bob) })
    expect(first.status).toBe('valid')
    if (first.status !== 'valid') return

    const copy = resealBundle(parseBundle(tar), unsealerFromKey(bob), [pub(dave)])
    expect(copy).not.toBe('not-for-me')
    if (copy === 'not-for-me') return
    const r = admitBundle(parseBundle(copy), { unsealer: unsealerFromKey(dave) })
    expect(r.status).toBe('valid')
    if (r.status !== 'valid') return
    expect(r.sealed).toBe(true)
    expect(toHex(r.envelopeHash), 'it is the same letter').toBe(toHex(first.envelopeHash))
    expect(toHex(r.envelope.author.k), 'signed by its author, not by who forwarded it').toBe(toHex(ethAddress(author)))
    expect((r.manifest.args as Map<string, string>).get('subject')).toBe('the plan')
    expect(toHex(r.attachments.get('pic.png')!)).toBe(toHex(img))
    expect(toHex(r.program)).toBe(toHex(program))
    expect(toHex(r.envelope.author.ek!), 'the author’s key binding survives').toBe(toHex(pub(author)))
  })

  it('only the new recipients can open the copy -- not a stranger, and not the forwarder unless listed', async () => {
    const tar = await original()
    const copy = resealBundle(parseBundle(tar), unsealerFromKey(bob), [pub(dave)]) as Uint8Array
    expect(admitBundle(parseBundle(copy), { unsealer: unsealerFromKey(eve) }).status).toBe('not-for-me')
    expect(admitBundle(parseBundle(copy), { unsealer: unsealerFromKey(bob) }).status).toBe('not-for-me')
    const both = resealBundle(parseBundle(tar), unsealerFromKey(bob), [pub(dave), pub(bob)]) as Uint8Array
    expect(admitBundle(parseBundle(both), { unsealer: unsealerFromKey(bob) }).status).toBe('valid')
  })

  it('uses a fresh key: no member of the copy repeats a member of the original', async () => {
    const tar = await original()
    const copy = resealBundle(parseBundle(tar), unsealerFromKey(bob), [pub(dave)]) as Uint8Array
    const a = parseTar(tar)
    const b = parseTar(copy)
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort())
    for (const [name, bytes] of a) expect(toHex(b.get(name)!), name).not.toBe(toHex(bytes))
  })

  it('leaves nothing readable in the copy', async () => {
    const copy = resealBundle(parseBundle(await original()), unsealerFromKey(bob), [pub(dave)]) as Uint8Array
    const text = Buffer.from(copy).toString('latin1')
    expect(text).not.toContain('for your eyes only')
    expect(text).not.toContain('the plan')
  })

  it('somebody who cannot open it cannot hand it on', async () => {
    expect(resealBundle(parseBundle(await original()), unsealerFromKey(eve), [pub(dave)])).toBe('not-for-me')
  })

  it('refuses a public bundle, and a recipient that is not a key', async () => {
    const open = await buildBundle(ethSigner(author), { program, type: 'memo' })
    expect(() => resealBundle(parseBundle(open), unsealerFromKey(bob), [pub(dave)])).toThrow(/not a sealed bundle/)
    const tar = await original()
    expect(() => resealBundle(parseBundle(tar), unsealerFromKey(bob), [new Uint8Array(31)])).toThrow(/32-byte/)
    expect(() => resealBundle(parseBundle(tar), unsealerFromKey(bob), [])).toThrow(/no recipients/)
  })

  it('a tampered member stops the forward rather than travelling on', async () => {
    const source = parseBundle(await original())
    const bad = new Uint8Array(source.manifestEnc!)
    bad[bad.length - 1] ^= 1
    expect(() => resealBundle({ ...source, manifestEnc: bad }, unsealerFromKey(bob), [pub(dave)])).toThrow()
  })
})
