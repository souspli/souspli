import { existsSync, readFileSync, writeFileSync } from 'node:fs'

// ── Where the time goes ──────────────────────────────────────────────────────
// A plain-text log in the profile folder, perf.log, kept for the last few runs.
// It exists because "slow with my library" could not be told apart from here:
// the cause was in one person's data, and the only instrument was a guess.
//
// What it holds is names and numbers: startup stages, how many of each kind of
// row the library has, how long each call from the window took, and when the
// main process was too busy to answer. No hashes, titles, keys or addresses,
// so it can be pasted into an issue. Nothing here touches the network.

const RUNS_KEPT = 5
const STALL_MS = 100
const TICK_MS = 50
const SEP = '════════ run '

interface Call {
  n: number
  total: number
  max: number
  /** Time spent before the handler gave the thread back: what freezes the app. */
  blocked: number
}

const started = Date.now()
const marks: [number, string][] = []
const spans: [string, number, string][] = []
const notes: [number, string][] = []
const calls = new Map<string, Call>()
const stalls: [number, number][] = []
let stalledTotal = 0
let stallCount = 0
let counts: Record<string, number> = {}
let file: string | null = null
let header = ''
let earlier = ''

const since = (): number => Date.now() - started

/** A stage of startup was reached. */
export function mark(name: string): void {
  marks.push([since(), name])
}

/** Something worth a line, with when it happened. */
export function note(text: string): void {
  if (notes.length < 200) notes.push([since(), text])
}

/** How long a piece of work took; `detail` is called when it ends. */
export async function span<T>(name: string, work: () => Promise<T>, detail?: (r: T) => string): Promise<T> {
  const t = Date.now()
  try {
    const r = await work()
    spans.push([name, Date.now() - t, detail ? detail(r) : ''])
    return r
  } catch (e) {
    spans.push([name, Date.now() - t, 'failed'])
    throw e
  }
}

/** How many of each thing this library has: the size of the problem. */
export function setCounts(c: Record<string, number>): void {
  counts = c
}

/** Wrap a handler of calls from the window, so each is timed by its name. */
export function timed<A extends unknown[], R>(channel: string, fn: (...a: A) => R): (...a: A) => R {
  return (...a: A): R => {
    const t = Date.now()
    const c = calls.get(channel) ?? { n: 0, total: 0, max: 0, blocked: 0 }
    calls.set(channel, c)
    c.n++
    const done = (): void => {
      const ms = Date.now() - t
      c.total += ms
      if (ms > c.max) c.max = ms
    }
    let r: R
    try {
      r = fn(...a)
    } finally {
      c.blocked += Date.now() - t
    }
    if (r instanceof Promise) void r.then(done, done)
    else done()
    return r
  }
}

/** Start writing to `path`, and start watching for the main process being too
 *  busy to answer. `about` is the first line: version and platform. */
export function open(path: string, about: string): void {
  file = path
  header = `${SEP}${new Date(started).toISOString()} · ${about}`
  try {
    if (existsSync(path)) {
      const runs = readFileSync(path, 'utf8').split(SEP).filter((r) => r.trim())
      earlier = runs.slice(-(RUNS_KEPT - 1)).map((r) => SEP + r.trimEnd()).join('\n\n')
    }
  } catch {
    /* an unreadable old log is simply not kept */
  }
  let due = Date.now() + TICK_MS
  setInterval(() => {
    const late = Date.now() - due
    if (late >= STALL_MS) {
      stallCount++
      stalledTotal += late
      // The worst are kept, not the first: a long run has many small ones.
      stalls.push([since() - late, late])
      if (stalls.length > 40) stalls.sort((a, b) => b[1] - a[1]).splice(30)
    }
    due = Date.now() + TICK_MS
  }, TICK_MS).unref()
  // Early and often at first, when the question is usually about startup.
  for (const s of [5, 15, 60, 300]) setTimeout(write, s * 1000).unref()
  setInterval(write, 15 * 60_000).unref()
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`

/** The report for this run, as text. */
export function report(): string {
  const lines = [header, `written ${secs(since())} after launch`, '']
  lines.push('startup stages (ms after launch)')
  for (const [at, name] of marks) lines.push(`  ${String(at).padStart(7)}  ${name}`)
  lines.push('', 'library')
  for (const [k, v] of Object.entries(counts)) lines.push(`  ${String(v).padStart(7)}  ${k}`)
  lines.push('', 'startup work (ms)')
  for (const [name, ms, detail] of spans) lines.push(`  ${String(ms).padStart(7)}  ${name}${detail ? `  (${detail})` : ''}`)
  if (notes.length) {
    lines.push('', 'notes (ms after launch)')
    for (const [at, text] of notes) lines.push(`  ${String(at).padStart(7)}  ${text}`)
  }
  lines.push('', `main process too busy to answer: ${stallCount} times, ${secs(stalledTotal)} in all (a stall is ${STALL_MS} ms or more)`)
  for (const [at, ms] of [...stalls].sort((a, b) => b[1] - a[1]).slice(0, 15).sort((a, b) => a[0] - b[0])) {
    lines.push(`  ${String(ms).padStart(7)} ms  at ${secs(at)}`)
  }
  lines.push('', 'calls from the window, slowest in total first (count, total ms, worst ms, ms holding the main process)')
  const rows = [...calls.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, 25)
  for (const [name, c] of rows) {
    lines.push(`  ${name.padEnd(30)} ${String(c.n).padStart(6)} ${String(c.total).padStart(8)} ${String(c.max).padStart(7)} ${String(c.blocked).padStart(8)}`)
  }
  return lines.join('\n')
}

/** Write the report now. Called on a timer and at quit. */
export function write(): void {
  if (!file) return
  try {
    writeFileSync(file, (earlier ? earlier + '\n\n' : '') + report() + '\n')
  } catch {
    /* a log that cannot be written must not stop anything */
  }
}
