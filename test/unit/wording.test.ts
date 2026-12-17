import { describe, expect, it } from 'vitest'
import { rough } from '../../src/core/wording.js'

describe('the word filter', () => {
  it('sees through the usual disguises', () => {
    for (const t of ['retard', 'RETARDS!', 'you r3t4rd', 'r e t a r d', 'r.e.t.a.r.d', 'retaaaard', 'rétard', 'ret​ard', 'rеtаrd', 'ret@rd', 'trannies', 'Kill  yourself', "I'll kill you", 'I’ll kill you', 'https://example.org/kill-yourself'])
      expect(rough(t), t).toBe(true)
    expect(rough(null, 'fine', 'kys')).toBe(true)
  })

  it('leaves ordinary talk alone', () => {
    for (const t of [
      '', 'Scunthorpe', 'Niger and Nigeria', 'spicy aspic', 'Pakistan', 'flame retardant', 'a chink in the armour', 'what the fuck is this shit', 'kill the process yourself',
      'I will kill your process', 'a b c d', '1 2 3 4 5', 'Привет, как дела', 'damn!', 'snigger', 'the porn filter', 'how do you kill zombies'
    ])
      expect(rough(t), t).toBe(false)
    expect(rough(null, undefined)).toBe(false)
  })
})
