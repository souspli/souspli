import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The packaging hook that keeps a native module for the wrong architecture out
// of an installer (scripts/after-pack.cjs). Nothing else can catch that: the
// tests run on the machine whose binaries were installed.

interface Hook {
  binaryArch(file: string): string | null
  fixNativeModules(o: {
    resourcesDir: string
    projectDir: string
    platform: string
    arch: string
    fetch?: (projectDir: string, platform: string, arch: string) => string
  }): { replaced: { file: string; had: string | null; now: string | null }[]; optional: { file: string; has: string | null }[] }
}
const hook = createRequire(import.meta.url)('../../scripts/after-pack.cjs') as Hook

/** The first bytes of a native binary, enough to say what it was built for. */
function header(kind: 'macho-x64' | 'macho-arm64' | 'macho-fat' | 'elf-x64' | 'elf-arm64' | 'pe-x64' | 'pe-arm64' | 'text'): Buffer {
  const b = Buffer.alloc(256)
  if (kind === 'macho-x64' || kind === 'macho-arm64') {
    b.writeUInt32LE(0xfeedfacf, 0)
    b.writeUInt32LE(kind === 'macho-x64' ? 0x01000007 : 0x0100000c, 4)
  } else if (kind === 'macho-fat') b.writeUInt32BE(0xcafebabe, 0)
  else if (kind === 'elf-x64' || kind === 'elf-arm64') {
    b.writeUInt32BE(0x7f454c46, 0)
    b.writeUInt16LE(kind === 'elf-x64' ? 62 : 183, 18)
  } else if (kind === 'pe-x64' || kind === 'pe-arm64') {
    b.writeUInt16LE(0x5a4d, 0)
    b.writeUInt32LE(0x80, 0x3c)
    b.write('PE\0\0', 0x80, 'latin1')
    b.writeUInt16LE(kind === 'pe-x64' ? 0x8664 : 0xaa64, 0x84)
  } else b.write('not a binary')
  return b
}

const SQLITE = 'better-sqlite3/build/Release/better_sqlite3.node'

/** A packed app's resources: node-datachannel, better-sqlite3 built like it
 *  unless said otherwise, and whatever else is asked for. */
function packed(datachannel: Parameters<typeof header>[0] | null, extra: Record<string, Parameters<typeof header>[0]> = {}): string {
  const others = { ...(datachannel && !(SQLITE in extra) ? { [SQLITE]: datachannel } : {}), ...extra }
  const resources = mkdtempSync(join(tmpdir(), 'after-pack-'))
  const put = (rel: string, kind: Parameters<typeof header>[0]): void => {
    const file = join(resources, 'app.asar.unpacked', 'node_modules', rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, header(kind))
  }
  if (datachannel) put('node-datachannel/build/Release/node_datachannel.node', datachannel)
  for (const [rel, kind] of Object.entries(others)) put(rel, kind)
  return resources
}

const fetchAs =
  (kind: Parameters<typeof header>[0], calls: string[] = []) =>
  (_project: string, platform: string, arch: string): string => {
    calls.push(`${platform}-${arch}`)
    const file = join(mkdtempSync(join(tmpdir(), 'after-pack-fetch-')), 'node_datachannel.node')
    writeFileSync(file, header(kind))
    return file
  }

describe('after-pack: native modules match the architecture being packed', () => {
  it('reads the architecture of Mach-O, ELF and PE binaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'after-pack-arch-'))
    const arch = (kind: Parameters<typeof header>[0]): string | null => {
      const f = join(dir, `${kind}.node`)
      writeFileSync(f, header(kind))
      return hook.binaryArch(f)
    }
    expect(arch('macho-x64')).toBe('x64')
    expect(arch('macho-arm64')).toBe('arm64')
    expect(arch('macho-fat')).toBe('universal')
    expect(arch('elf-x64')).toBe('x64')
    expect(arch('elf-arm64')).toBe('arm64')
    expect(arch('pe-x64')).toBe('x64')
    expect(arch('pe-arm64')).toBe('arm64')
    expect(arch('text')).toBeNull()
  })

  it('the macOS x64 app packed on Apple Silicon gets the x64 node-datachannel', () => {
    const resourcesDir = packed('macho-arm64', { [SQLITE]: 'macho-x64' })
    const calls: string[] = []
    const { replaced, optional } = hook.fixNativeModules({ resourcesDir, projectDir: '/nowhere', platform: 'darwin', arch: 'x64', fetch: fetchAs('macho-x64', calls) })
    expect(calls).toEqual(['darwin-x64'])
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toMatchObject({ had: 'arm64', now: 'x64' })
    expect(hook.binaryArch(replaced[0]!.file)).toBe('x64')
    expect(optional).toEqual([])
  })

  it('a binary that already matches is left alone, and nothing is downloaded', () => {
    const calls: string[] = []
    const out = hook.fixNativeModules({ resourcesDir: packed('macho-arm64'), projectDir: '/nowhere', platform: 'darwin', arch: 'arm64', fetch: fetchAs('macho-arm64', calls) })
    expect(out).toEqual({ replaced: [], optional: [] })
    expect(calls).toEqual([])
  })

  it('stops the build when the library is for the wrong architecture', () => {
    const resourcesDir = packed('macho-x64', { [SQLITE]: 'macho-arm64' })
    expect(() => hook.fixNativeModules({ resourcesDir, projectDir: '/nowhere', platform: 'darwin', arch: 'x64', fetch: fetchAs('macho-x64') })).toThrow(
      /not built for darwin-x64[\s\S]*better_sqlite3\.node is arm64/
    )
  })

  it('stops the build when the replacement is itself wrong, or a required module is missing', () => {
    expect(() =>
      hook.fixNativeModules({ resourcesDir: packed('macho-arm64', { [SQLITE]: 'macho-x64' }), projectDir: '/nowhere', platform: 'darwin', arch: 'x64', fetch: fetchAs('macho-arm64') })
    ).toThrow(/node_datachannel\.node is arm64/)
    expect(() => hook.fixNativeModules({ resourcesDir: packed(null, { [SQLITE]: 'macho-x64' }), projectDir: '/nowhere', platform: 'darwin', arch: 'x64', fetch: fetchAs('macho-x64') })).toThrow(
      /node_datachannel\.node is missing from the packed app/
    )
  })

  it('reports optional speed-ups for another architecture without stopping, and ignores prebuilds folders', () => {
    const resourcesDir = packed('elf-x64', {
      'utp-native/build/Release/utp_native.node': 'elf-arm64',
      'some-addon/prebuilds/linux-arm64/addon.node': 'elf-arm64'
    })
    const out = hook.fixNativeModules({ resourcesDir, projectDir: '/nowhere', platform: 'linux', arch: 'x64', fetch: fetchAs('elf-x64') })
    expect(out.replaced).toEqual([])
    expect(out.optional.map((o) => o.file.replace(/\\/g, '/'))).toEqual(['utp-native/build/Release/utp_native.node'])
  })
})
