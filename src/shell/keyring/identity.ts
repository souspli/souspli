import { secp256k1, schnorr } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { extract } from '@noble/hashes/hkdf.js'
import { nip44Decrypt, toHex, type Signer, type Unsealer } from '../../format/index.js'

// ── An identity: one private key, and what may be done with it ───────────────
// The half of the keyring that is the same on every platform. Where the key is
// kept, and how it is encrypted there, is each platform's own: index.ts on the
// desktop, the Keystore or Keychain on a phone.

const NOSTR_DERIVATION_MESSAGE = 'thing-nostr-derivation-v1'

export interface PublicIdentity {
  /** eth-eip191 signing address (20 bytes). */
  address: Uint8Array
  /** nostr x-only pubkey (32 bytes) — encryption / `ek` duty. */
  nostrPubkey: Uint8Array
}

function personalSignDigest(message: Uint8Array): Uint8Array {
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${message.length}`)
  const buf = new Uint8Array(prefix.length + message.length)
  buf.set(prefix, 0)
  buf.set(message, prefix.length)
  return keccak_256(buf)
}

function ethPersonalSign(privkey: Uint8Array, message: Uint8Array): Uint8Array {
  const digest = personalSignDigest(message)
  const recd = secp256k1.sign(digest, privkey, { prehash: false, format: 'recovered' })
  const out = new Uint8Array(65)
  out.set(recd.subarray(1, 65), 0) // @noble is rec||r||s; eth wants r||s||v
  out[64] = recd[0]! + 27
  return out
}

function ethAddress(privkey: Uint8Array): Uint8Array {
  const uncompressed = secp256k1.Point.fromBytes(secp256k1.getPublicKey(privkey, true)).toBytes(false)
  const addr = keccak_256(uncompressed.subarray(1))
  return addr.subarray(addr.length - 20)
}

/** Derive the Nostr/encryption key deterministically from a signed message
 *  (§6): sign a fixed domain string with the identity key, hash the signature. */
function deriveNostrKey(privkey: Uint8Array): Uint8Array {
  const sig = ethPersonalSign(privkey, new TextEncoder().encode(NOSTR_DERIVATION_MESSAGE))
  return sha256(sig)
}

/** Domain separation for one-time ballot keys. */
export const BALLOT_KEY_DOMAIN = 'souspli-ballot-key-v1:'

/**
 * The one-time secret an identity votes with on one ballot: the hash of the
 * identity's signature over the ballot's hash, exactly as the Nostr key is
 * derived. Nobody without the identity key can link it to the identity or
 * compute it; the identity can always derive it again, so nothing is stored.
 * Exported for tests.
 */
export function deriveBallotKey(privkey: Uint8Array, ballotHash: string): Uint8Array {
  return sha256(ethPersonalSign(privkey, new TextEncoder().encode(BALLOT_KEY_DOMAIN + ballotHash)))
}

/** conversation_key = HKDF-extract("nip44-v2", ecdh_x). Computed HERE, in the
 *  keyring, so `format` never sees the identity key — it only receives the
 *  derived symmetric conversation key via nip44Decrypt. */
function conversationKeyLocal(privkey: Uint8Array, xonlyPub: Uint8Array): Uint8Array {
  const pub = new Uint8Array(33)
  pub[0] = 0x02
  pub.set(xonlyPub, 1)
  const sharedX = secp256k1.getSharedSecret(privkey, pub).subarray(1)
  return extract(sha256, sharedX, new TextEncoder().encode('nip44-v2'))
}

export class Identity {
  #privkey: Uint8Array
  #nostrPriv: Uint8Array
  readonly #address: Uint8Array
  readonly #nostrPub: Uint8Array
  #locked = false

  constructor(privkey: Uint8Array) {
    this.#privkey = privkey
    this.#nostrPriv = deriveNostrKey(privkey)
    this.#address = ethAddress(privkey)
    this.#nostrPub = schnorr.getPublicKey(this.#nostrPriv)
  }

  /** The nostr secret, for signing events on that network.
   *
   *  Deliberately narrow: this is the ONLY key material that leaves this class
   *  besides the human-driven export below, and it exists because a relay event
   *  must be signed by the key the thing's envelope names. It never signs a
   *  thing -- that is the eth key's job and a different scheme entirely. */
  get nostrSecret(): Uint8Array {
    return this.#nostrPriv
  }

  /** The raw secret, hex — for the human-driven backup flow ONLY. The UI must
   *  gate this behind an explicit confirmation. */
  exportSecretHex(): string {
    if (this.#locked) throw new Error('keyring is locked')
    return toHex(this.#privkey)
  }

  get identity(): PublicIdentity {
    return { address: this.#address, nostrPubkey: this.#nostrPub }
  }

  /** The Signer handed to `format` for publishing. */
  get signer(): Signer {
    return {
      scheme: 'eth-eip191',
      pubkey: this.#address,
      sign: async (signingInput: Uint8Array) => {
        if (this.#locked) throw new Error('keyring is locked')
        return ethPersonalSign(this.#privkey, signingInput)
      }
    }
  }

  /**
   * A Signer for this identity's one-time key on one ballot. A secret-ballot
   * vote is signed by this key and by nothing that names you. As with the
   * identity key, only the ability to sign leaves here, never the secret.
   */
  ballotSigner(ballotHash: string): Signer {
    if (this.#locked) throw new Error('keyring is locked')
    if (!/^[0-9a-f]{64}$/.test(ballotHash)) throw new Error('bad ballot hash')
    const secret = deriveBallotKey(this.#privkey, ballotHash)
    return {
      scheme: 'eth-eip191',
      pubkey: ethAddress(secret),
      sign: async (signingInput: Uint8Array) => {
        if (this.#locked) throw new Error('keyring is locked')
        return ethPersonalSign(secret, signingInput)
      }
    }
  }

  /** The Unsealer handed to `format` for reading sealed things. Returns the
   *  content key CK; the identity key stays here. */
  get unsealer(): Unsealer {
    return {
      unwrap: (epk: Uint8Array, wrap: Uint8Array): Uint8Array | null => {
        if (this.#locked) return null
        try {
          const convKey = conversationKeyLocal(this.#nostrPriv, epk)
          const ck = nip44Decrypt(wrap, convKey)
          return ck.length === 32 ? ck : null
        } catch {
          return null
        }
      }
    }
  }

  /** Zero the in-memory key material. After this, sign/unseal fail. */
  lock(): void {
    this.#privkey.fill(0)
    this.#nostrPriv.fill(0)
    this.#locked = true
  }
}
