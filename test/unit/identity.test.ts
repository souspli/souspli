import { schnorr } from '@noble/curves/secp256k1.js'
import { describe, expect, it } from 'vitest'
import { toHex } from '../../src/format/index.js'
import { Identity } from '../../src/shell/keyring/identity.js'
import { ethAddress } from '../format/helpers.js'

// The same private key must be the same person on every device it is imported
// to: same author address, same relay key. These values are for good.
describe('an identity', () => {
  const secret = new Uint8Array(32).fill(7)

  it('is the same person wherever its key is', () => {
    const { identity, nostrSecret } = new Identity(secret.slice())
    expect(toHex(identity.address)).toBe(toHex(ethAddress(secret)))
    expect(toHex(identity.nostrPubkey)).toBe(toHex(schnorr.getPublicKey(nostrSecret)))
    expect({ address: toHex(identity.address), nostrPubkey: toHex(identity.nostrPubkey) }).toMatchInlineSnapshot(`
      {
        "address": "4a62316623ad457f02cdc5d997ded67a383ec569",
        "nostrPubkey": "f786bc08e0b2a91da2ddb25ae30aa53fa35c8113aba27b91340043242d7c2221",
      }
    `)
  })

  it('signs nothing once locked', async () => {
    const id = new Identity(secret.slice())
    id.lock()
    await expect(id.signer.sign(new Uint8Array(1))).rejects.toThrow('locked')
    expect(() => id.exportSecretHex()).toThrow('locked')
  })
})
