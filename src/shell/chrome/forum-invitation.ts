// An invitation to a forum is its address: where the forum's own letter can be
// asked for by hash. It carries no secret and grants nothing. Whoever follows
// it still has to join, and a forum that admits by proof still asks for one.
//
//   https://souspli.org/f#<the forum's hash, 64 hex>
//
// The hash sits after the #, which a browser does not send to the site. The
// forum's letter is fetched from the project's relay; an invitation names no
// other relay yet, and one that does is refused rather than half understood.

// On its own, importing nothing: the desktop's page and the shared core both read it.
const BASE = 'https://souspli.org/f#'
const HEX64 = /^[0-9a-f]{64}$/

export function forumInvitation(root: string): string {
  return `${BASE}${root}`
}

/** The forum an invitation points at, or null. A bare hash is taken too. */
export function invitedForum(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const t = text.trim()
  const hash = t.startsWith(BASE) ? t.slice(BASE.length) : t
  return HEX64.test(hash) ? hash : null
}
