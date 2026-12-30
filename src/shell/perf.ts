import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Session } from 'node:inspector'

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

// ── What a stall was doing ───────────────────────────────────────────────────
// A stall says when the main process was stuck, not on what. So for the first
// while of every run the engine's own sampler is on (a look at the stack every
// few milliseconds), and each stall in that time is charged to the code that
// was running: which of the app's functions, inside which library.
// Function and package names only: no arguments, no data.

const SAMPLE_FOR_MS = 20_000
const SAMPLE_EVERY_US = 2000
const OUTSIDE = 'outside JavaScript: Electron itself'

interface ProfileNode {
  id: number
  callFrame: { functionName: string; url: string }
  children?: number[]
}
export interface CpuProfile {
  nodes: ProfileNode[]
  startTime: number
  samples?: number[]
  timeDeltas?: number[]
}

/** For each stall, where its samples were, heaviest first. */
const blame = new Map<number, string[]>()
let sampled: { until: number } | null = null

const packageOf = (url: string): string | null => {
  const m = /node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(url)
  return m ? m[1]!.replace(/\\/g, '/') : null
}

/**
 * Charge each stall to what the profile saw in it. `startedAt` is the stall
 * clock's reading when the profile's own clock read `profile.startTime`.
 * A sample is described from its stack: the innermost of the app's own
 * functions, and the library it had called into (if any).
 */
export function attribute(profile: CpuProfile, startedAt: number, windows: [number, number][]): Map<number, string[]> {
  const out = new Map<number, string[]>()
  const { samples, timeDeltas } = profile
  if (!samples || !timeDeltas) return out
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  const parent = new Map<number, number>()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  const label = new Map<number, string>()
  const describe = (id: number): string => {
    const known = label.get(id)
    if (known !== undefined) return known
    const leaf = byId.get(id)!.callFrame
    let own = ''
    let pkg = ''
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
      const f = byId.get(at)!.callFrame
      const p = packageOf(f.url)
      if (p) pkg ||= p
      else if (/^(file:|[A-Za-z]:|\/)/.test(f.url) && f.functionName) {
        own = f.functionName
        break
      }
    }
    // No JavaScript was running at all: the time went in Electron's own
    // code on this thread (making a window, starting the graphics process).
    const text = leaf.functionName === '(idle)' ? OUTSIDE : [own || '(not in a function of the app)', pkg].filter(Boolean).join(' › ')
    label.set(id, text)
    return text
  }
  const totals = windows.map(() => new Map<string, number>())
  let t = profile.startTime
  for (let i = 0; i < samples.length; i++) {
    t += timeDeltas[i] ?? 0
    const at = startedAt + (t - profile.startTime) / 1000
    const ms = (timeDeltas[i + 1] ?? SAMPLE_EVERY_US) / 1000
    for (let w = 0; w < windows.length; w++) {
      const [from, length] = windows[w]!
      if (at < from || at > from + length) continue
      const what = describe(samples[i]!)
      totals[w]!.set(what, (totals[w]!.get(what) ?? 0) + ms)
    }
  }
  windows.forEach(([from], w) => {
    const rows = [...totals[w]!.entries()].sort((a, b) => b[1] - a[1]).filter(([, ms]) => ms >= 5).slice(0, 5)
    if (rows.length) out.set(from, rows.map(([what, ms]) => `${String(Math.round(ms)).padStart(5)} ms  ${what}`))
  })
  return out
}

function sample(): void {
  try {
    const session = new Session()
    session.connect()
    session.post('Profiler.enable')
    session.post('Profiler.setSamplingInterval', { interval: SAMPLE_EVERY_US })
    session.post('Profiler.start', () => {
      const startedAt = since()
      sampled = { until: startedAt + SAMPLE_FOR_MS }
      setTimeout(() => {
        session.post('Profiler.stop', (err, result) => {
          session.disconnect()
          if (err || !result) return
          for (const [k, v] of attribute(result.profile as unknown as CpuProfile, startedAt, stalls)) blame.set(k, v)
          write()
        })
      }, SAMPLE_FOR_MS).unref()
    })
  } catch {
    /* no sampler: the stalls are still listed, without their causes */
  }
}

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
  sample()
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
  if (sampled) lines.push('', `what each stall in the first ${secs(sampled.until)} was doing is listed under it (the app's function › the library it had called)`)
  lines.push('', `main process too busy to answer: ${stallCount} times, ${secs(stalledTotal)} in all (a stall is ${STALL_MS} ms or more)`)
  for (const [at, ms] of [...stalls].sort((a, b) => b[1] - a[1]).slice(0, 15).sort((a, b) => a[0] - b[0])) {
    lines.push(`  ${String(ms).padStart(7)} ms  at ${secs(at)}`)
    for (const line of blame.get(at) ?? []) lines.push(`             ${line}`)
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
