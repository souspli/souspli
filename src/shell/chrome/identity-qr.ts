import { identityModules } from '../keyring/transfer.js'

/** The private key as a picture. Black on white whatever the theme: a code the
 *  other way round is one that many readers cannot see. */
export function identityQr(privkeyHex: string): HTMLCanvasElement {
  const { size, dark } = identityModules(privkeyHex)
  const SCALE = 6
  const c = document.createElement('canvas')
  c.width = c.height = size * SCALE
  c.style.imageRendering = 'pixelated'
  c.setAttribute('role', 'img')
  c.setAttribute('aria-label', 'Your private key, as a QR code')
  c.setAttribute('data-testid', 'identity-qr')
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, c.width, c.height)
  ctx.fillStyle = '#000'
  for (const [x, y] of dark) ctx.fillRect(x * SCALE, y * SCALE, SCALE, SCALE)
  return c
}
