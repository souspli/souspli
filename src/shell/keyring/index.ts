import { safeStorage } from 'electron'
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import { fromHex, toHex } from '../../format/index.js'
import { Identity, type PublicIdentity } from './identity.js'

export { BALLOT_KEY_DOMAIN, deriveBallotKey, type PublicIdentity } from './identity.js'

// ── Keyring — with identity.ts, the ONLY code that touches private key bytes (brief §2) ──
//
// Custody: the identity is a secp256k1 private key, generated locally and stored
// encrypted at rest. It is unlocked into memory for the session and zeroed on
// lock/quit.
//
// The injected-interface rule (§2.2): `format` and the cage receive a `Signer`
// and an `Unsealer`, never key bytes. `signer.sign(...)` returns a signature;
// the Unsealer returns the symmetric content key CK. A bug in `format` or the
// cage yields a wrong result, never key exfiltration — they structurally cannot
// hold the identity key.

const IDENTITY_FILE = 'identity.key.enc'
/** The PUBLIC half, in the clear beside the key, so `souspli identity` and
 *  `souspli profiles` can say who a profile is without decrypting anything
 *  (cli.ts). Public keys only: nothing here is a secret. */
const PUBLIC_IDENTITY_FILE = 'identity.pub.json'

// At-rest encoding scheme markers (first byte of the identity file).
const SCHEME_SAFE_STORAGE = 0x01
const SCHEME_SOFTWARE = 0x02

// ── At-rest custody ──────────────────────────────────────────────────────────
// PHASE 3: keys are kept in PURE SOFTWARE. If Electron safeStorage (OS Keychain
// / DPAPI / libsecret) is available it is used; otherwise the key is encrypted
// with a STATIC application key (XChaCha) — this is NOT real protection (a fixed
// key means anyone with the file can decrypt it), but the plaintext key never
// touches disk, and software storage is the accepted posture for now.
//
// LATER: proper OS-backed key storage (and, on that path, a hardware-wallet
// Signer). The UI will carry an explicit "your key is stored in software"
// warning. `SHELL_FORCE_SOFTWARE_KEYS=1` forces software mode even where
// safeStorage exists (deterministic dev/CI).

const SOFTWARE_KEY = sha256(
  new TextEncoder().encode('thing-shell-software-key-storage-v1-NOT-SECURE')
)

function useSafeStorage(): boolean {
  if (process.env.SHELL_FORCE_SOFTWARE_KEYS === '1') return false
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function encryptAtRest(plaintextHex: string): Buffer {
  if (useSafeStorage()) {
    const blob = safeStorage.encryptString(plaintextHex)
    return Buffer.concat([Buffer.from([SCHEME_SAFE_STORAGE]), blob])
  }
  const nonce = randomBytes(24)
  const ct = xchacha20poly1305(SOFTWARE_KEY, nonce).encrypt(new TextEncoder().encode(plaintextHex))
  return Buffer.concat([Buffer.from([SCHEME_SOFTWARE]), Buffer.from(nonce), Buffer.from(ct)])
}

function decryptAtRest(file: Buffer): string {
  const scheme = file[0]
  const payload = file.subarray(1)
  if (scheme === SCHEME_SAFE_STORAGE) {
    return safeStorage.decryptString(payload)
  }
  if (scheme === SCHEME_SOFTWARE) {
    const nonce = payload.subarray(0, 24)
    const ct = payload.subarray(24)
    return new TextDecoder().decode(xchacha20poly1305(SOFTWARE_KEY, nonce).decrypt(ct))
  }
  throw new Error(`unknown at-rest scheme byte ${scheme}`)
}

/** The identity file exists but could not be read (corrupt, foreign-machine
 *  safeStorage blob, unknown scheme, garbled payload). Carries the path so
 *  the boot error can point the human at the file and its .bak siblings. */
export class KeyringLoadError extends Error {
  constructor(
    readonly path: string,
    cause: unknown
  ) {
    super(`identity file unreadable: ${path} (${(cause as Error)?.message ?? String(cause)})`)
    this.name = 'KeyringLoadError'
  }
}

/** The desktop's keyring: an Identity (identity.ts), and where it is kept. */
export class Keyring extends Identity {
  /** Actual at-rest custody: `os` (safeStorage) or `software` (static-key). The
   *  UI shows this so the safety warning tells the truth, not a constant. */
  #storage: 'os' | 'software' = 'software'

  private constructor(privkey: Uint8Array) {
    super(privkey)
  }

  /** Generate a new identity and persist it encrypted-at-rest. */
  static create(userDataDir: string): Keyring {
    const privkey = secp256k1.utils.randomSecretKey()
    const kr = new Keyring(privkey)
    // Encrypt the hex-encoded key at rest; the plaintext key bytes never touch
    // disk (safeStorage in production; a loud gated fallback in dev/CI).
    Keyring.writeIdentity(userDataDir, privkey)
    kr.#storage = useSafeStorage() ? 'os' : 'software'
    return kr
  }

  /** Load an existing identity, or null if none exists. Throws
   *  `KeyringLoadError` on an unreadable/garbled file — the CALLER decides
   *  what to tell the human; this code never regenerates over a file that
   *  might still be recoverable. */
  static load(userDataDir: string): Keyring | null {
    const path = join(userDataDir, IDENTITY_FILE)
    if (!existsSync(path)) return null
    try {
      const file = readFileSync(path)
      const hex = decryptAtRest(file)
      // A decryptable-but-garbled payload must not silently become a broken
      // identity: require exactly the hex of a valid secp256k1 scalar.
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('payload is not a 32-byte key')
      const privkey = fromHex(hex)
      secp256k1.getPublicKey(privkey, true) // throws on 0 or k >= n
      const kr = new Keyring(privkey)
      kr.#storage = file[0] === SCHEME_SAFE_STORAGE ? 'os' : 'software'
      return kr
    } catch (e) {
      throw new KeyringLoadError(path, e)
    }
  }

  static loadOrCreate(userDataDir: string): Keyring {
    return Keyring.load(userDataDir) ?? Keyring.create(userDataDir)
  }

  /** Write `privkey` as the machine's identity, encrypted at rest in the SAME
   *  format `load` reads (scheme byte + encrypted hex). Atomic (tmp + rename),
   *  and any existing identity file is first copied to a timestamped
   *  `identity.key.enc.bak-<ms>` — the only way back after a replacement. */
  static writeIdentity(userDataDir: string, privkey: Uint8Array): void {
    if (privkey.length !== 32) throw new Error('identity key must be 32 bytes')
    secp256k1.getPublicKey(privkey, true) // throws on 0 or k >= n
    mkdirSync(userDataDir, { recursive: true })
    const path = join(userDataDir, IDENTITY_FILE)
    if (existsSync(path)) copyFileSync(path, `${path}.bak-${Date.now()}`)
    const tmp = `${path}.tmp`
    const sealed = encryptAtRest(toHex(privkey))
    writeFileSync(tmp, sealed)
    renameSync(tmp, path)
    Keyring.writePublic(userDataDir, new Keyring(privkey).identity, sealed[0] === SCHEME_SAFE_STORAGE ? 'os' : 'software')
  }

  /** Write the public sidecar (see PUBLIC_IDENTITY_FILE). Atomic, like the key. */
  static writePublic(userDataDir: string, id: PublicIdentity, storage: 'os' | 'software'): void {
    const path = join(userDataDir, PUBLIC_IDENTITY_FILE)
    const tmp = `${path}.tmp`
    const body = { v: 1, scheme: 'eth-eip191', address: toHex(id.address), nostrPubkey: toHex(id.nostrPubkey), storage }
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`)
    renameSync(tmp, path)
  }

  /** Write the public sidecar for a loaded identity if it is missing or stale:
   *  identities made before it existed get one the next time the app opens. */
  ensurePublic(userDataDir: string): void {
    const path = join(userDataDir, PUBLIC_IDENTITY_FILE)
    const want = toHex(this.identity.address)
    try {
      const have = JSON.parse(readFileSync(path, 'utf8')) as { address?: unknown; storage?: unknown }
      if (have.address === want && have.storage === this.#storage) return
    } catch {
      /* missing or unreadable: write it */
    }
    Keyring.writePublic(userDataDir, this.identity, this.#storage)
  }

  /** How the key is stored at rest, for the UI safety warning. */
  get keyStorage(): 'os' | 'software' {
    return this.#storage
  }

}
