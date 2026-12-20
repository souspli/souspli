import { describe, expect, it } from 'vitest'
import { namesakes } from '../../src/core/namesakes.js'

const who = (...names: string[]): string[] => [...namesakes(new Map(names.map((n, i) => [String(i), n])))].map((k) => names[Number(k)]!).sort()

describe('people who go by the same name', () => {
  it('finds names that look the same at a glance', () => {
    for (const twin of ['Sean2', 'sean2', 'Se an2', 'Séan2', 'Sean2.', 'Ｓean2']) expect(who('Sean2', twin, 'Ada')).toEqual(['Sean2', twin].sort())
    expect(who('Will', 'WiIl', 'W1ll')).toHaveLength(3)
    expect(who('Bob', 'B0b')).toHaveLength(2)
  })

  it('leaves different names alone', () => {
    expect(who('Ada', 'Bob', 'Sean', 'Sean2', '李', '王', '🦊', '🐻', '!!', '??')).toEqual([])
  })

  it('does not take an address written into a name at its word', () => {
    expect(who('Eve 0x9d2149…74a7', 'Ada')).toEqual(['Eve 0x9d2149…74a7'])
  })
})
