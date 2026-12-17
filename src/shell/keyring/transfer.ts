import { encodeQR } from 'qr'

// ── An identity, carried to another device as a QR code ──────────────────────
//
// The code IS the private key, as readable as the key printed in words, so it
// belongs behind the same warning. It says what it is, so that the app can tell
// it from any other code and a person who scans it with something else can see
// that they should not have.

const PREFIX = 'SOUSPLI-PRIVATE-KEY:1:'

/** Capitals and digits only: a QR code packs those tighter than it does text. */
export function identityCode(privkeyHex: string): string {
  if (!/^[0-9a-f]{64}$/.test(privkeyHex)) throw new Error('not a private key')
  return PREFIX + privkeyHex.toUpperCase()
}

/** The private key in a scanned code, or null for any other code. */
export function readIdentityCode(text: string): string | null {
  const t = text.trim()
  if (!t.startsWith(PREFIX)) return null
  const hex = t.slice(PREFIX.length)
  return /^[0-9A-F]{64}$/.test(hex) ? hex.toLowerCase() : null
}

/** Dark modules as [x, y], and how many modules wide it is with its margin. */
export function identityModules(privkeyHex: string): { size: number; dark: [number, number][] } {
  const rows = encodeQR(identityCode(privkeyHex), 'raw', { ecc: 'medium', border: 4 })
  return { size: rows.length, dark: rows.flatMap((row, y) => row.flatMap((on, x) => (on ? [[x, y] as [number, number]] : []))) }
}
