// ── Classification ───────────────────────────────────────────────────────────
// Letters can be marked with a level and codewords, the way government papers
// are: SECRET//TINMAN. The marking is yours and local, like a folder or a tag:
// it is not in the letter and goes nowhere. What it governs is the API: a key
// is cleared to a level, and for each codeword to a level, and is shown and
// may touch only what its clearance covers. The window is not governed by it.

export const LEVELS = ['UNCLASSIFIED', 'CLASSIFIED', 'SECRET', 'TOP SECRET'] as const
export const TOP = LEVELS.length - 1

/** What a letter is marked. Level 0 with no codewords is "not marked". */
export interface Marking {
  level: number
  codewords: string[]
}

/** What a key is cleared for: a level for letters with no codeword, and a
 *  level for each codeword it has been read into. */
export interface Clearance {
  level: number
  codewords: Record<string, number>
}

export const UNMARKED: Marking = { level: 0, codewords: [] }
export const UNCLEARED: Clearance = { level: 0, codewords: {} }

const level = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= TOP) return v
  if (typeof v === 'string') {
    const i = (LEVELS as readonly string[]).indexOf(v.trim().toUpperCase().replace(/[\s_-]+/g, ' '))
    if (i >= 0) return i
  }
  return null
}

/** A codeword as it is kept: capitals, digits and dashes. Null if it is not one. */
export function cleanCodeword(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const w = v.trim().toUpperCase().replace(/[\s_]+/g, '-')
  // Not a level's name: SECRET//SECRET would read as nonsense.
  return /^[A-Z0-9][A-Z0-9-]{0,31}$/.test(w) && !(LEVELS as readonly string[]).includes(w.replace(/-/g, ' ')) ? w : null
}

/** A marking from anything, or null if any part of it is wrong. */
export function cleanMarking(v: unknown): Marking | null {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const l = level(o.level)
  if (l === null) return null
  const words = Array.isArray(o.codewords) ? o.codewords : o.codewords === undefined ? [] : null
  if (!words || words.length > 16) return null
  const clean = words.map(cleanCodeword)
  if (clean.some((w) => w === null)) return null
  return { level: l, codewords: [...new Set(clean as string[])].sort() }
}

/** A clearance from anything; what is wrong in it is dropped, which can only clear for less. */
export function cleanClearance(v: unknown): Clearance {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const codewords: Record<string, number> = {}
  const given = o.codewords && typeof o.codewords === 'object' && !Array.isArray(o.codewords) ? (o.codewords as Record<string, unknown>) : {}
  for (const [k, l] of Object.entries(given).slice(0, 64)) {
    const word = cleanCodeword(k)
    const at = level(l)
    if (word && at !== null) codewords[word] = at
  }
  return { level: level(o.level) ?? 0, codewords }
}

/**
 * May a key with this clearance have a letter with this marking?
 * With no codeword on it: the key's level must reach the letter's.
 * With codewords: the key must hold EVERY one of them, each at the letter's
 * level or above. Its general level does not come into it: being cleared for
 * TINMAN at SECRET is what lets it see SECRET//TINMAN.
 */
export function mayAccess(c: Clearance, m: Marking): boolean {
  if (m.codewords.length === 0) return c.level >= m.level
  return m.codewords.every((w) => Object.hasOwn(c.codewords, w) && c.codewords[w]! >= m.level)
}

/** SECRET//TINMAN//OZ */
export function banner(m: Marking): string {
  return [LEVELS[m.level] ?? LEVELS[0], ...m.codewords].join('//')
}

/** The clearance as the API tells a key about itself. */
export function describeClearance(c: Clearance): { level: string; codewords: { codeword: string; level: string }[]; levels: readonly string[] } {
  return {
    level: LEVELS[c.level]!,
    codewords: Object.entries(c.codewords).sort(([a], [b]) => a.localeCompare(b)).map(([codeword, l]) => ({ codeword, level: LEVELS[l]! })),
    levels: LEVELS
  }
}
