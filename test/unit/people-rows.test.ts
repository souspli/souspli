import { describe, expect, it } from 'vitest'
import { comparePeople, inPeopleView, listPeople, matchesPerson, type PersonRow } from '../../src/shell/chrome/people-rows'

const person = (over: Partial<PersonRow>): PersonRow => ({
  authorScheme: 'eth-eip191',
  authorKey: 'aa'.repeat(20),
  name: null,
  selfName: null,
  note: '',
  things: 1,
  lastSeen: 0,
  sealable: false,
  mine: false,
  vouches: 0,
  vouchesFromTribe: 0,
  subscribed: false,
  feeds: null,
  ...over
})

const crier = person({ authorKey: '4934b9' + '0'.repeat(30) + 'd8a8', name: 'The Town Crier', things: 900, lastSeen: 50, subscribed: true })
const dorami = person({ authorKey: '0acc00' + '1'.repeat(30) + 'f5af', name: 'dorami', selfName: 'Dorami', things: 8, lastSeen: 40, vouches: 2, vouchesFromTribe: 1 })
const stranger = person({ authorKey: '856714' + '2'.repeat(30) + 'e1d1', things: 3, lastSeen: 60 })
const claimed = person({ authorKey: 'bd4747' + '3'.repeat(30) + 'f0ac', selfName: 'Alice', things: 3, lastSeen: 10, vouches: 2 })
const me = person({ authorKey: 'd8790b' + '4'.repeat(30) + '5632', selfName: 'Sean', things: 16, mine: true })
const all = [stranger, crier, me, claimed, dorami]
const names = (rows: PersonRow[]): string[] => rows.map((r) => r.name ?? r.selfName ?? r.authorKey.slice(0, 6))

describe('comparePeople', () => {
  it('sorts by letters, most first, as the default does', () => {
    expect(names(listPeople(all, 'all', '', { key: 'letters', desc: true }))).toEqual(['The Town Crier', 'Sean', 'dorami', '856714', 'Alice'])
  })

  it('sorts names without regard to case, and keeps the unnamed last in both directions', () => {
    const up = listPeople(all, 'all', '', { key: 'name', desc: false })
    expect(names(up).slice(0, 2)).toEqual(['dorami', 'The Town Crier'])
    expect(up.slice(2).every((r) => !r.name)).toBe(true)
    const down = listPeople(all, 'all', '', { key: 'name', desc: true })
    expect(names(down).slice(0, 2)).toEqual(['The Town Crier', 'dorami'])
    expect(down.slice(2).every((r) => !r.name)).toBe(true)
  })

  it('breaks ties the same way every time: more letters, then the address', () => {
    const a = listPeople(all, 'all', '', { key: 'name', desc: false }).slice(2)
    const b = listPeople([...all].reverse(), 'all', '', { key: 'name', desc: false }).slice(2)
    expect(names(a)).toEqual(names(b))
    expect(names(a)).toEqual(['Sean', '856714', 'Alice'])
  })

  it('sorts by vouches, counting the tribe’s when the totals are equal', () => {
    expect(names(listPeople(all, 'all', '', { key: 'vouches', desc: true })).slice(0, 2)).toEqual(['dorami', 'Alice'])
  })

  it('sorts by the last letter and by address', () => {
    expect(names(listPeople(all, 'all', '', { key: 'last', desc: true }))[0]).toBe('856714')
    expect(comparePeople(dorami, crier, { key: 'address', desc: false })).toBeLessThan(0)
  })
})

describe('matchesPerson', () => {
  it('finds by your name, their name, or part of the address', () => {
    expect(matchesPerson(crier, 'town')).toBe(true)
    expect(matchesPerson(dorami, 'DORA')).toBe(true)
    expect(matchesPerson(claimed, 'alice')).toBe(true)
    expect(matchesPerson(crier, '0x4934')).toBe(true)
    expect(matchesPerson(crier, 'D8A8')).toBe(true)
    expect(matchesPerson(crier, 'alice')).toBe(false)
    expect(matchesPerson(stranger, '')).toBe(true)
  })

  it('does not treat a word as an address', () => {
    // "dead" is hex, and is in nobody's key here; "cafe" likewise.
    expect(matchesPerson(crier, 'dead')).toBe(false)
    expect(matchesPerson(crier, 'crier')).toBe(true)
  })
})

describe('views', () => {
  it('Unnamed is the keys you have not named, never your own', () => {
    expect(names(all.filter((r) => inPeopleView(r, 'unnamed'))).sort()).toEqual(['856714', 'Alice'])
  })
  it('Subscribed is the keys you subscribe to', () => {
    expect(names(all.filter((r) => inPeopleView(r, 'subscribed')))).toEqual(['The Town Crier'])
  })
  it('a search narrows a view', () => {
    expect(names(listPeople(all, 'unnamed', 'ali', { key: 'letters', desc: true }))).toEqual(['Alice'])
  })
})
