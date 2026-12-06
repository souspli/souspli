import { describe, expect, it } from 'vitest'
import { compareRows, fmtBytes, type OrganizerRow } from '../../src/shell/chrome/organizer-rows.js'

// The organizer sorts in the page, over every row at once. Two things are easy
// to get subtly wrong and are pinned here: rows with nothing in the sorted
// column go last whichever way it is sorted, and equal rows keep one order.

let n = 0
const row = (over: Partial<OrganizerRow>): OrganizerRow => ({
  envelopeHash: String(++n).padStart(64, '0'),
  authorScheme: 'eth-eip191',
  authorKey: 'aa',
  type: 'article',
  receivedAt: n,
  created: 0,
  sealed: false,
  read: false,
  isFork: false,
  size: null,
  folderId: null,
  tags: [],
  selfName: null,
  feed: null,
  mine: false,
  toMe: false,
  ...over
})
const from = (r: OrganizerRow): string => r.petname ?? r.authorKey
const folder = (r: OrganizerRow): string => (r.folderId === null ? '' : `f${r.folderId}`)
const titles = (rows: OrganizerRow[], key: Parameters<typeof compareRows>[2]['key'], dir: 1 | -1): (string | null | undefined)[] =>
  [...rows].sort((a, b) => compareRows(a, b, { key, dir }, from, folder)).map((r) => r.title)

describe('organizer sort', () => {
  it('sorts titles without regard to case, numbers as numbers, untitled last both ways', () => {
    const rows = [row({ title: 'banana' }), row({ title: null }), row({ title: 'Apple' }), row({ title: 'item 10' }), row({ title: 'item 9' })]
    expect(titles(rows, 'title', 1)).toEqual(['Apple', 'banana', 'item 9', 'item 10', null])
    expect(titles(rows, 'title', -1)).toEqual(['item 10', 'item 9', 'banana', 'Apple', null])
  })

  it('sorts by size with the unmeasured last both ways', () => {
    const rows = [row({ title: 'm', size: 500 }), row({ title: '?', size: null }), row({ title: 'l', size: 9000 }), row({ title: 's', size: 2 })]
    expect(titles(rows, 'size', -1)).toEqual(['l', 'm', 's', '?'])
    expect(titles(rows, 'size', 1)).toEqual(['s', 'm', 'l', '?'])
  })

  it('breaks ties newest first, so equal rows never shuffle', () => {
    const rows = [row({ title: 'old', type: 'memo', receivedAt: 1 }), row({ title: 'new', type: 'memo', receivedAt: 5 }), row({ title: 'mid', type: 'memo', receivedAt: 3 })]
    expect(titles(rows, 'type', 1)).toEqual(['new', 'mid', 'old'])
    expect(titles(rows, 'type', -1)).toEqual(['new', 'mid', 'old'])
  })

  it('sorts by sender name, folder and tags, with the unfiled and untagged last', () => {
    const rows = [
      row({ title: 'a', petname: 'Zed', folderId: 2, tags: ['x'] }),
      row({ title: 'b', petname: 'amy', folderId: null, tags: [] }),
      row({ title: 'c', petname: 'Bob', folderId: 1, tags: ['a', 'b'] })
    ]
    expect(titles(rows, 'from', 1)).toEqual(['b', 'c', 'a'])
    expect(titles(rows, 'folder', 1)).toEqual(['c', 'a', 'b'])
    expect(titles(rows, 'folder', -1)).toEqual(['a', 'c', 'b'])
    expect(titles(rows, 'tags', 1)).toEqual(['c', 'a', 'b'])
  })
})

describe('fmtBytes', () => {
  it('reads like a file manager', () => {
    expect(fmtBytes(null)).toBe('—')
    expect(fmtBytes(0)).toBe('0 B')
    expect(fmtBytes(999)).toBe('999 B')
    expect(fmtBytes(1000)).toBe('1.00 kB')
    expect(fmtBytes(15_300)).toBe('15.3 kB')
    expect(fmtBytes(2_500_000)).toBe('2.50 MB')
    expect(fmtBytes(750_000_000)).toBe('750 MB')
  })
})
