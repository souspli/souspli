import { banner, cleanMarking, describeClearance, mayAccess, type Clearance, type Marking } from './classification.js'
import type { Permission } from './config.js'
import type { Caller, Methods } from './server.js'

// ── What the API can be asked ────────────────────────────────────────────────
// Each method is one of the calls the app's own window makes, by name, with
// the one permission it needs. Nothing is here by default: a call the window
// can make and this table does not list cannot be made over the API at all.
// Left out on purpose: anything that shows or changes the identity's key,
// installs an update, opens a window or a menu, or writes a draft.

/** Method name → [permission, the window's call it runs]. */
const TABLE: Record<string, [Permission, string]> = {
  // READ: what is here. Private letters are dropped from every answer unless
  // the key also holds PRIVATE (see scrub).
  identity: ['READ', 'shell:identity'],
  feed: ['READ', 'shell:feed-page'],
  people: ['READ', 'shell:people-rows'],
  folders: ['READ', 'shell:folders'],
  'folder-counts': ['READ', 'shell:folder-counts'],
  tags: ['READ', 'shell:tags'],
  forums: ['READ', 'shell:forums'],
  forum: ['READ', 'shell:forum'],
  'forum-listing': ['READ', 'shell:forum-listing'],
  'forum-state': ['READ', 'shell:forum-state'],
  'forum-front': ['READ', 'shell:forum-front'],
  'forum-item': ['READ', 'shell:forum-item'],
  thread: ['READ', 'shell:thread'],
  votes: ['READ', 'shell:votes'],
  replies: ['READ', 'shell:replies'],
  attestations: ['READ', 'shell:attestations'],
  relays: ['READ', 'shell:relays'],
  'relay-arrivals': ['READ', 'shell:relay-arrivals'],
  transfers: ['READ', 'shell:transfers'],
  sharing: ['READ', 'shell:seed-status'],
  offers: ['READ', 'shell:offers'],
  subscriptions: ['READ', 'shell:subscriptions'],

  export: ['EXPORT', 'shell:export-base64'],

  ingest: ['INGEST', 'shell:ingest'],

  fetch: ['FETCH', 'shell:fetch'],
  'fetch-offer': ['FETCH', 'shell:fetch-offer'],
  'transfer-cancel': ['FETCH', 'shell:transfer-cancel'],

  // FORUM: these sign letters with the identity's key and post them.
  'forum-invited': ['FORUM', 'shell:forum-invited'],
  'forum-join': ['FORUM', 'shell:forum-join'],
  'forum-join-invited': ['FORUM', 'shell:forum-join-invited'],
  'forum-switch': ['FORUM', 'shell:forum-switch'],
  'forum-leave': ['FORUM', 'shell:forum-leave'],
  'forum-name': ['FORUM', 'shell:forum-name'],
  'forum-submit': ['FORUM', 'shell:forum-submit'],
  vote: ['FORUM', 'shell:vote'],

  'relay-post': ['POST', 'shell:relay-post'],
  'relay-mine': ['POST', 'shell:relay-mine'],
  'relay-remove-post': ['POST', 'shell:relay-remove-post'],

  'relay-add': ['RELAYS', 'shell:relay-add'],
  'relay-remove': ['RELAYS', 'shell:relay-remove'],
  'community-join': ['RELAYS', 'shell:community-join'],

  'share-start': ['SHARE', 'shell:seed-start'],
  'share-stop': ['SHARE', 'shell:seed-stop'],

  subscribe: ['SUBSCRIBE', 'shell:subscribe'],
  unsubscribe: ['SUBSCRIBE', 'shell:unsubscribe'],

  filing: ['ORGANIZE', 'shell:filing'],
  'set-petname': ['ORGANIZE', 'shell:set-petname'],

  delete: ['DELETE', 'shell:delete']
}

const MAX_PARAMS = 4

/** Take private letters out of an answer: any row marked sealed, wherever in
 *  the answer it is. */
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((v) => !(v && typeof v === 'object' && (v as { sealed?: unknown }).sealed === true)).map(scrub)
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrub(v)]))
  }
  return value
}

const HASH = /^[0-9a-f]{64}$/

/** Does `value` name, anywhere in it, a letter in `denied`? */
export function names(value: unknown, denied: ReadonlySet<string>): boolean {
  if (denied.size === 0) return false
  if (typeof value === 'string') return HASH.test(value) && denied.has(value)
  if (Array.isArray(value)) return value.some((v) => names(v, denied))
  if (value && typeof value === 'object') return Object.values(value).some((v) => names(v, denied))
  return false
}

/**
 * Take out of an answer everything about letters the key is not cleared for:
 * any row (an object in a list) that names one, and any single value that is
 * one. By value, not by field name: a row that points at a hidden letter (a
 * reply to it, a vote on it) says the letter exists, so it goes too.
 */
export function withhold(value: unknown, denied: ReadonlySet<string>): unknown {
  if (denied.size === 0) return value
  if (Array.isArray(value)) return value.filter((v) => !names(v, denied)).map((v) => withhold(v, denied))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' && names(v, denied) ? null : withhold(v, denied)]))
  }
  return names(value, denied) ? null : value
}

/** The letters a clearance does not cover, of those that are marked at all. */
export function deniedTo(clearance: Clearance, markings: ReadonlyMap<string, Marking>): Set<string> {
  const out = new Set<string>()
  for (const [hash, m] of markings) if (!mayAccess(clearance, m)) out.add(hash)
  return out
}

/** What each method needs before it is passed on, beyond its permission. */
const CHECKS: Record<string, (params: unknown[]) => string | null> = {
  ingest: (p) => (typeof p[0] === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(p[0]) ? null : 'ingest takes the letter’s file as base64'),
  // Not file:, and not a name (which resolves to who knows what): the window
  // may open a file its person chose; a caller on the network may not make
  // this computer read one of its own.
  fetch: (p) => (typeof p[0] === 'string' && /^(magnet:|https:\/\/)/i.test(p[0].trim()) ? null : 'fetch takes a magnet: or https:// locator')
}

/**
 * The methods, given a way to make one of the window's calls. `perf` is the
 * one method that is not a window call: the performance report as text.
 */
export interface Classified {
  /** Every marked letter. Asked at each call: a marking changed in the window applies to the next one. */
  markings(): ReadonlyMap<string, Marking>
  mark(hashes: string[], marking: Marking): number
}

export function buildMethods(
  call: (channel: string, params: unknown[]) => unknown,
  has: (channel: string) => boolean,
  perfReport: () => string,
  classified: Classified = { markings: () => new Map(), mark: () => 0 }
): Methods {
  const methods: Methods = {}
  /** Run `work` for this caller with the letters it is not cleared for out of
   *  reach: it cannot name one in what it asks, and is told nothing of one in
   *  the answer. A letter it may not have is, to it, a letter that is not here. */
  const cleared = async (params: unknown[], caller: Caller, work: () => unknown): Promise<unknown> => {
    const denied = deniedTo(caller.clearance, classified.markings())
    if (names(params, denied)) throw new Error('no such letter')
    const result = await work()
    // Asked again: what was marked while the call ran is withheld too.
    return withhold(result, deniedTo(caller.clearance, classified.markings()))
  }
  for (const [name, [permission, channel]] of Object.entries(TABLE)) {
    // A row naming a call the app does not have is a mistake here, not a
    // method that fails later.
    if (!has(channel)) throw new Error(`the API lists ${name} for ${channel}, which the app does not answer`)
    methods[name] = {
      permission,
      async run(params: unknown[], caller: Caller) {
        if (params.length > MAX_PARAMS) throw new Error('too many params')
        const wrong = CHECKS[name]?.(params)
        if (wrong) throw new Error(wrong)
        return await cleared(params, caller, async () => {
          const result = await call(channel, params)
          return permission === 'READ' && !caller.permissions.includes('PRIVATE') ? scrub(result) : result
        })
      }
    }
  }
  methods.perf = { permission: 'PERF', run: () => perfReport() }
  // What the key itself is cleared for. Any key may ask: it is about itself.
  methods.clearance = { permission: null, run: (_params, caller) => describeClearance(caller.clearance) }
  // The markings of letters, for those the key may have.
  methods.markings = {
    permission: 'READ',
    run: (params, caller) =>
      cleared(params, caller, () => {
        const want = Array.isArray(params[0]) ? new Set(params[0].filter((h): h is string => typeof h === 'string')) : null
        return [...classified.markings()]
          .filter(([hash]) => !want || want.has(hash))
          .map(([envelopeHash, m]) => ({ envelopeHash, level: m.level, codewords: m.codewords, banner: banner(m) }))
      })
  }
  // Mark letters. A key marks only what it can see, and only with a marking it
  // could itself see afterwards: it cannot put a letter out of its own reach,
  // and so cannot be used to hide things from the keys beside it.
  methods.classify = {
    permission: 'CLASSIFY',
    run: (params, caller) =>
      cleared(params, caller, () => {
        const hashes = Array.isArray(params[0]) ? params[0].filter((h): h is string => typeof h === 'string' && HASH.test(h)) : []
        const marking = cleanMarking(params[1])
        if (hashes.length === 0 || hashes.length > 20_000) throw new Error('classify takes a list of letters and a marking: {"level":"SECRET","codewords":["TINMAN"]}')
        if (!marking) throw new Error('that is not a marking: a level (UNCLASSIFIED, CLASSIFIED, SECRET, TOP SECRET) and codewords of capitals, digits and dashes')
        if (!mayAccess(caller.clearance, marking)) throw new Error(`this key is not cleared for ${banner(marking)}`)
        return { marked: classified.mark(hashes, marking), banner: banner(marking) }
      })
  }
  return methods
}

/** For the API page and the docs: every method and what it needs. */
export const METHOD_PERMISSIONS: Record<string, Permission> = {
  ...Object.fromEntries(Object.entries(TABLE).map(([n, [p]]) => [n, p])),
  perf: 'PERF',
  markings: 'READ',
  classify: 'CLASSIFY'
}
