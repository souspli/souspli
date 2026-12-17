import { describe, expect, it } from 'vitest'
import decodeQR from 'qr/decode.js'
import { identityCode, identityModules, readIdentityCode } from '../../src/shell/keyring/transfer.js'

const KEY = '0123456789abcdef'.repeat(4)

/** The picture a camera would be shown. */
function picture(privkeyHex: string, scale = 4): { width: number; height: number; data: Uint8Array } {
  const { size, dark } = identityModules(privkeyHex)
  const width = size * scale
  const data = new Uint8Array(width * width * 4).fill(255)
  for (const [x, y] of dark) {
    for (let row = y * scale; row < (y + 1) * scale; row++) {
      for (let col = x * scale; col < (x + 1) * scale; col++) data.fill(0, (row * width + col) * 4, (row * width + col) * 4 + 3)
    }
  }
  return { width, height: width, data }
}

describe('an identity as a QR code', () => {
  it('comes back out of the picture as it went in', () => {
    expect(readIdentityCode(decodeQR(picture(KEY)))).toBe(KEY)
  })

  it('says what it is, and is not mistaken for anything else', () => {
    expect(identityCode(KEY)).toBe(`SOUSPLI-PRIVATE-KEY:1:${KEY.toUpperCase()}`)
    expect(readIdentityCode(KEY)).toBeNull()
    expect(readIdentityCode('https://example.org')).toBeNull()
    expect(readIdentityCode('SOUSPLI-PRIVATE-KEY:2:' + KEY.toUpperCase())).toBeNull()
    expect(readIdentityCode(identityCode(KEY) + '0')).toBeNull()
    expect(() => identityCode('abc')).toThrow('not a private key')
  })
})
