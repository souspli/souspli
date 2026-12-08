// ── The People grid's rows: what one is, how they are ordered and found ──────
//
// Apart from the page (people.ts) because none of it touches the page, so the
// ordering and the search can be tested on their own.

export interface PersonRow {
  authorScheme: string
  authorKey: string
  /** Your name for this key. Yours alone; null when you have not given one. */
  name: string | null
  /** The name this key gave itself (nametag, card). Their claim. */
  selfName: string | null
  note: string
  /** How many of their letters you hold. */
  things: number
  /** When the newest of them arrived. */
  lastSeen: number
  /** A private-letter key is known for them. */
  sealable: boolean
  mine: boolean
  /** Vouches you hold about this key, and how many come from your tribe. */
  vouches: number
  vouchesFromTribe: number
  subscribed: boolean
  /** The feeds subscribed to; null is everything. Only when subscribed. */
  feeds: string[] | null
}

export type PeopleSortKey = 'name' | 'self' | 'address' | 'letters' | 'last' | 'vouches'
export interface PeopleSort {
  key: PeopleSortKey
  desc: boolean
}
export type PeopleView = 'all' | 'unnamed' | 'subscribed'

export const PEOPLE_SORT_KEYS: readonly PeopleSortKey[] = ['name', 'self', 'address', 'letters', 'last', 'vouches']

const text = (a: string | null, b: string | null): number | null => {
  // A row without the name goes last whichever way the column is sorted: a
  // blank is not a value to be first at.
  if (!a && !b) return 0
  if (!a) return null
  if (!b) return null
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
}

/** Order two people. Ties fall to the most letters, then the address, so the
 *  order is the same every time. */
export function comparePeople(a: PersonRow, b: PersonRow, sort: PeopleSort): number {
  const dir = sort.desc ? -1 : 1
  let c = 0
  switch (sort.key) {
    case 'name':
    case 'self': {
      const av = sort.key === 'name' ? a.name : a.selfName
      const bv = sort.key === 'name' ? b.name : b.selfName
      const t = text(av, bv)
      if (t === null) return av ? -1 : 1
      c = t * dir
      break
    }
    case 'address':
      c = a.authorKey.localeCompare(b.authorKey) * dir
      break
    case 'letters':
      c = (a.things - b.things) * dir
      break
    case 'last':
      c = (a.lastSeen - b.lastSeen) * dir
      break
    case 'vouches':
      c = (a.vouches - b.vouches || a.vouchesFromTribe - b.vouchesFromTribe) * dir
      break
  }
  return c || b.things - a.things || a.authorKey.localeCompare(b.authorKey)
}

/** Does this person match what was typed: part of your name for them, of
 *  theirs, or of the address (with or without 0x, any case). */
export function matchesPerson(r: PersonRow, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (r.name && r.name.toLowerCase().includes(q)) return true
  if (r.selfName && r.selfName.toLowerCase().includes(q)) return true
  const hex = q.replace(/^0x/, '')
  return hex.length > 0 && /^[0-9a-f]+$/.test(hex) && r.authorKey.toLowerCase().includes(hex)
}

export function inPeopleView(r: PersonRow, view: PeopleView): boolean {
  if (view === 'unnamed') return !r.name && !r.mine
  if (view === 'subscribed') return r.subscribed
  return true
}

export function listPeople(rows: PersonRow[], view: PeopleView, query: string, sort: PeopleSort): PersonRow[] {
  return rows.filter((r) => inPeopleView(r, view) && matchesPerson(r, query)).sort((a, b) => comparePeople(a, b, sort))
}
