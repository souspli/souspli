import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanClearance, type Clearance } from './classification.js'
import { parseSshKey } from './ssh.js'

// ── What the API is allowed to be ────────────────────────────────────────────
// One file in the profile folder: whether it is on, where it listens, and
// which SSH keys may use it for what. Off, with no keys, until someone says
// otherwise on the API page.

/**
 * What a key may do. A flat set, as in robby-mover: no wildcard, nothing
 * implies anything else, and a key with none can sign in and do nothing.
 * Every method names exactly one (methods.ts).
 */
export const PERMISSIONS = {
  READ: 'See the feed, people, folders, forums, relays and transfers. Not private letters.',
  PRIVATE: 'With READ: private (sealed) letters are listed too.',
  EXPORT: 'Download a letter’s original file.',
  PERF: 'Read the performance report: timings and counts, no content.',
  INGEST: 'Add a letter, through the same checks as opening a file.',
  FETCH: 'Start and cancel downloads of letters on offer.',
  FORUM: 'Join forums, post, comment and vote AS YOU: these are signed with your key.',
  POST: 'Post your letters to relays, and take them down.',
  RELAYS: 'Add and remove relays.',
  SHARE: 'Start and stop sharing a letter by torrent.',
  SUBSCRIBE: 'Subscribe to authors and unsubscribe.',
  ORGANIZE: 'File letters into folders, tag them, and name people.',
  CLASSIFY: 'Mark letters with a level and codewords, within what the key itself is cleared for.',
  DELETE: 'Delete letters from this library.'
} as const
export type Permission = keyof typeof PERMISSIONS
export const isPermission = (p: unknown): p is Permission => typeof p === 'string' && Object.hasOwn(PERMISSIONS, p)

export interface ApiKey {
  name: string
  /** The public key line as it was pasted, trimmed. */
  line: string
  fingerprint: string
  permissions: Permission[]
  /** What marked letters it may have (classification.ts). Unmarked ones only, until it is given more. */
  clearance: Clearance
  added: number
}

export interface ApiConfig {
  enabled: boolean
  port: number
  /** Names of the network interfaces to listen on, as the OS gives them. */
  interfaces: string[]
  keys: ApiKey[]
}

export const DEFAULT_PORT = 7443
const EMPTY: ApiConfig = { enabled: false, port: DEFAULT_PORT, interfaces: [], keys: [] }

/** Anything read from disk or sent from the window, made into a config or refused piece by piece. */
export function cleanConfig(raw: unknown): ApiConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const port = typeof r.port === 'number' && Number.isInteger(r.port) && r.port >= 1024 && r.port <= 65535 ? r.port : DEFAULT_PORT
  const interfaces = Array.isArray(r.interfaces) ? [...new Set(r.interfaces.filter((i): i is string => typeof i === 'string' && i.length > 0 && i.length <= 128))].slice(0, 32) : []
  const keys: ApiKey[] = []
  for (const k of Array.isArray(r.keys) ? r.keys.slice(0, 64) : []) {
    const o = (k && typeof k === 'object' ? k : {}) as Record<string, unknown>
    const parsed = parseSshKey(o.line)
    if (!parsed || keys.some((x) => x.fingerprint === parsed.fingerprint)) continue
    keys.push({
      name: (typeof o.name === 'string' && o.name.trim() ? o.name.trim() : parsed.comment || 'a key').slice(0, 60),
      line: String(o.line).trim(),
      fingerprint: parsed.fingerprint,
      permissions: Array.isArray(o.permissions) ? [...new Set(o.permissions.filter(isPermission))] : [],
      clearance: cleanClearance(o.clearance),
      added: typeof o.added === 'number' ? o.added : Date.now()
    })
  }
  return { enabled: r.enabled === true, port, interfaces, keys }
}

/** The folder with the config, the certificate and its key. Private to this user where the OS has such a thing. */
export class ApiStore {
  constructor(private readonly dir: string) {}

  private path(name: string): string {
    return join(this.dir, name)
  }

  private write(name: string, text: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = this.path(name + '.tmp')
    writeFileSync(tmp, text, { mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* Windows: the profile folder's own protection is what there is */
    }
    renameSync(tmp, this.path(name))
  }

  load(): ApiConfig {
    try {
      return existsSync(this.path('config.json')) ? cleanConfig(JSON.parse(readFileSync(this.path('config.json'), 'utf8'))) : { ...EMPTY }
    } catch {
      // Unreadable is OFF, never "on with whatever could be salvaged".
      return { ...EMPTY }
    }
  }

  save(config: ApiConfig): void {
    this.write('config.json', JSON.stringify(cleanConfig(config), null, 2) + '\n')
  }

  cert(): { certPem: string; keyPem: string } | null {
    try {
      return { certPem: readFileSync(this.path('server.crt'), 'utf8'), keyPem: readFileSync(this.path('server.key'), 'utf8') }
    } catch {
      return null
    }
  }

  saveCert(c: { certPem: string; keyPem: string }): void {
    this.write('server.key', c.keyPem)
    this.write('server.crt', c.certPem)
  }
}
