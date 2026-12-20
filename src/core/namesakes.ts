// ── Two people, one name ─────────────────────────────────────────────────────
//
// A forum name is whatever its owner typed, so nothing stops a second person
// from typing yours. Where that has happened the forum shows each one's address
// beside the name. This decides where it has happened.
//
// Erring toward "the same" is cheap: it costs a short address on the screen.
// It is not a full table of lookalikes: a name written with another alphabet's
// letters can still pass for yours, which is why the address is also shown
// wherever something is about to be done to a person.

/** What a name amounts to at a glance: case, accents, spacing, punctuation and
 *  the easily confused 0/O and 1/l/I do not tell two people apart. */
export function glance(name: string): string {
  const plain = name.normalize('NFKD').toLowerCase()
  const bare = plain
    .replace(/0/g, 'o')
    .replace(/[1i|]/g, 'l')
    .replace(/[^\p{L}\p{N}\p{S}]/gu, '')
  return bare || plain
}

/** A name that carries something like an address might be claiming one. */
const CLAIMS_ADDRESS = /0x|…|\.{3}/i

/** The keys, from a forum's names, whose name alone does not say who they are. */
export function namesakes(names: ReadonlyMap<string, string>): Set<string> {
  const byGlance = new Map<string, string[]>()
  const out = new Set<string>()
  for (const [key, name] of names) {
    if (CLAIMS_ADDRESS.test(name)) out.add(key)
    const g = glance(name)
    const same = byGlance.get(g)
    if (same) same.push(key)
    else byGlance.set(g, [key])
  }
  for (const keys of byGlance.values()) if (keys.length > 1) for (const k of keys) out.add(k)
  return out
}
