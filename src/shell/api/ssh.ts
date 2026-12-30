import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'

// ── SSH ed25519 keys, as the API's logins ────────────────────────────────────
// A key is given as the line ssh-keygen writes to id_ed25519.pub, and named by
// the fingerprint `ssh-keygen -lf` prints. Signatures are plain ed25519 over
// the bytes described in server.ts, not the SSHSIG file format.

export interface SshKey {
  /** The 32-byte ed25519 public key. */
  raw: Uint8Array
  /** `SHA256:` and the unpadded base64 of the hash of the key as SSH encodes it. */
  fingerprint: string
  comment: string
}

const b64 = (s: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null
  return new Uint8Array(Buffer.from(s, 'base64'))
}

/** Read one `ssh-ed25519 AAAA… comment` line. Null for anything else: another
 *  key type, options in front, or a blob that is not what it says it is. */
export function parseSshKey(line: unknown): SshKey | null {
  if (typeof line !== 'string' || line.length > 1024) return null
  const parts = line.trim().split(/\s+/)
  if (parts[0] !== 'ssh-ed25519' || !parts[1]) return null
  const blob = b64(parts[1])
  // string "ssh-ed25519", then string of 32 bytes; each with a 4-byte length.
  if (!blob || blob.length !== 4 + 11 + 4 + 32) return null
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  if (view.getUint32(0) !== 11 || Buffer.from(blob.subarray(4, 15)).toString('latin1') !== 'ssh-ed25519') return null
  if (view.getUint32(15) !== 32) return null
  const fingerprint = 'SHA256:' + Buffer.from(sha256(blob)).toString('base64').replace(/=+$/, '')
  return { raw: blob.slice(19), fingerprint, comment: parts.slice(2).join(' ').slice(0, 120) }
}

/** Is `signature` (64 bytes, base64) this key's over `message`? */
export function verifySsh(key: Uint8Array, message: string, signatureB64: unknown): boolean {
  if (typeof signatureB64 !== 'string' || signatureB64.length > 128) return false
  const sig = b64(signatureB64)
  if (!sig || sig.length !== 64) return false
  try {
    return ed25519.verify(sig, new TextEncoder().encode(message), key)
  } catch {
    return false
  }
}
