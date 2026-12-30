// ── The organizer's rows, and the order they are listed in ──────────────────
//
// Apart from the page (organizer.ts) because none of it touches the page: what
// a row is, how one compares with another, and how a size is written. That
// keeps it testable on its own -- a sort that is subtly unstable is the kind
// of bug nobody reports and everybody feels.

export interface FolderRow {
  id: number
  parentId: number | null
  name: string
  createdAt: number
}

export interface OrganizerRow {
  envelopeHash: string
  authorScheme: string
  authorKey: string
  petname?: string | null
  title?: string | null
  type: string
  receivedAt: number
  created: number
  sealed: boolean
  read: boolean
  isFork: boolean
  /** Bytes; null when not yet measured. */
  size: number | null
  folderId: number | null
  tags: string[]
  /** The author's own name for themselves. A claim. */
  selfName: string | null
  /** The feed its pointer named. The poster's claim. */
  feed: string | null
  /** Decided in main from this shell's identity. */
  mine: boolean
  toMe: boolean
  /** Its classification, when it has one. */
  marking?: { level: number; codewords: string[] } | null
}

export type SortKey = 'title' | 'type' | 'from' | 'size' | 'received' | 'folder' | 'tags'
export interface Sort {
  key: SortKey
  dir: 1 | -1
}

/** "1.4 MB". Decimal units, as file managers show them. */
export function fmtBytes(n: number | null): string {
  if (n === null) return '—'
  if (n < 1000) return `${n} B`
  const units = ['kB', 'MB', 'GB', 'TB']
  let v = n
  let u = -1
  do {
    v /= 1000
    u++
  } while (v >= 1000 && u < units.length - 1)
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`
}

/** The order rows are listed in. Exported for its own test: a sort that is
 *  subtly unstable is the kind of bug nobody reports and everybody feels. */
export function compareRows(
  a: OrganizerRow,
  b: OrganizerRow,
  sort: Sort,
  fromText: (r: OrganizerRow) => string,
  folderText: (r: OrganizerRow) => string
): number {
  const text = (x: string, y: string): number => x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true })
  // Whatever has no value for the column goes last in BOTH directions: an
  // empty title is not "before A", it is not there.
  const blanksLast = (x: string, y: string): number | null => (!x && !y ? 0 : !x ? 1 : !y ? -1 : null)
  let c = 0
  switch (sort.key) {
    case 'title': {
      const x = a.title ?? ''
      const y = b.title ?? ''
      c = blanksLast(x, y) ?? text(x, y) * sort.dir
      break
    }
    case 'type':
      c = text(a.type, b.type) * sort.dir
      break
    case 'from':
      c = text(fromText(a), fromText(b)) * sort.dir
      break
    case 'size':
      c = a.size === null && b.size === null ? 0 : a.size === null ? 1 : b.size === null ? -1 : (a.size - b.size) * sort.dir
      break
    case 'received':
      c = (a.receivedAt - b.receivedAt) * sort.dir
      break
    case 'folder': {
      const x = folderText(a)
      const y = folderText(b)
      c = blanksLast(x, y) ?? text(x, y) * sort.dir
      break
    }
    case 'tags': {
      const x = a.tags.join(', ')
      const y = b.tags.join(', ')
      c = blanksLast(x, y) ?? text(x, y) * sort.dir
      break
    }
  }
  // Ties fall back to newest first, then to the hash, so the order is total
  // and a refresh never shuffles equal rows.
  return c || b.receivedAt - a.receivedAt || (a.envelopeHash < b.envelopeHash ? -1 : a.envelopeHash > b.envelopeHash ? 1 : 0)
}

/** A filing rule: letters that match are put in a folder and tagged as they
 *  arrive. */
export interface FilingRule {
  id: number
  kind: 'sender' | 'feed' | 'type'
  scheme: string
  value: string
  folderId: number | null
  tags: string[]
  createdAt: number
}

export interface FolderCount {
  total: number
  unread: number
}

/** What each folder holds counting the folders inside it, from what each
 *  holds directly. The key `null` is everything: the letters filed nowhere
 *  plus every folder. A folder whose parent is missing counts as top-level,
 *  and a loop (which the library refuses to make) cannot hang this. */
export function rollUpFolderCounts(
  folders: FolderRow[],
  direct: { folderId: number | null; total: number; unread: number }[]
): Map<number | null, FolderCount> {
  const out = new Map<number | null, FolderCount>()
  const known = new Set(folders.map((f) => f.id))
  for (const f of folders) out.set(f.id, { total: 0, unread: 0 })
  out.set(null, { total: 0, unread: 0 })
  const parent = new Map(folders.map((f) => [f.id, f.parentId !== null && known.has(f.parentId) ? f.parentId : null]))
  for (const d of direct) {
    // A count for a folder that no longer exists belongs to nobody but the total.
    let at: number | null = d.folderId !== null && known.has(d.folderId) ? d.folderId : null
    const seen = new Set<number>()
    // Up to the top, which is counted last. A loop is left the first time a
    // folder comes round again, and what was in it still counts at the top.
    while (at !== null && !seen.has(at)) {
      seen.add(at)
      const c = out.get(at)!
      c.total += d.total
      c.unread += d.unread
      at = parent.get(at) ?? null
    }
    const all = out.get(null)!
    all.total += d.total
    all.unread += d.unread
  }
  return out
}

/** The folders from the top down to `id`, for a path line. Empty for the root
 *  or a folder that does not exist. */
export function folderPath(folders: FolderRow[], id: number | null): FolderRow[] {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const path: FolderRow[] = []
  const seen = new Set<number>()
  for (let at = id; at !== null && byId.has(at) && !seen.has(at); at = byId.get(at)!.parentId) {
    seen.add(at)
    path.unshift(byId.get(at)!)
  }
  return path
}
