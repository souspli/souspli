// electron-builder afterPack hook: every native module in the packed app must
// be built for the architecture being packed.
//
// better-sqlite3 is compiled for the target by electron-builder (npmRebuild).
// node-datachannel is not: its install script downloads a prebuilt N-API
// binary for the machine running `pnpm install`, and it builds with cmake-js,
// which the rebuild step does not drive. The macOS release packs x64 and arm64
// in one job on an Apple Silicon runner, so the x64 app shipped the arm64
// binary and every transfer failed with "webtorrent could not be loaded ...
// incompatible architecture (have 'arm64', need 'x86_64')".
//
// This runs after the app directory is assembled and before it is signed. It
// replaces node-datachannel's binary with the prebuild for the target when the
// two differ, then checks every unpacked native module. The build stops if one
// the app cannot run without (REQUIRED) is for another architecture; the
// optional speed-ups, which their callers load inside a try, are reported. A
// wrong binary cannot be found by the tests, which run on the machine that
// installed it.

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')

/** The native modules the app cannot run without, relative to the unpacked
 *  node_modules: the library (better-sqlite3) and webtorrent's WebRTC, which
 *  it imports at load. Anything else native is an optional speed-up (uTP,
 *  msgpackr's extractor) that falls back when it does not load. */
const REQUIRED = [
  path.join('better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
  path.join('node-datachannel', 'build', 'Release', 'node_datachannel.node')
]

/** builder-util's Arch enum, by value. */
const ARCH_NAMES = ['ia32', 'x64', 'armv7l', 'arm64', 'universal']

/** The architecture a native binary was built for: 'x64', 'arm64', 'ia32',
 *  'armv7l', 'universal' (a fat Mach-O), or null when it cannot be told. */
function binaryArch(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(64)
    fs.readSync(fd, head, 0, 64, 0)
    const magic = head.readUInt32LE(0)
    if (magic === 0xfeedfacf || magic === 0xfeedface) {
      // Mach-O: cputype follows the magic.
      return { 0x01000007: 'x64', 0x0100000c: 'arm64', 0x00000007: 'ia32' }[head.readUInt32LE(4)] ?? null
    }
    if (head.readUInt32BE(0) === 0xcafebabe || head.readUInt32BE(0) === 0xcafebabf) return 'universal'
    if (head.readUInt32BE(0) === 0x7f454c46) {
      // ELF: e_machine.
      return { 62: 'x64', 183: 'arm64', 3: 'ia32', 40: 'armv7l' }[head.readUInt16LE(18)] ?? null
    }
    if (head.readUInt16LE(0) === 0x5a4d) {
      // PE: the COFF header's Machine, after "PE\0\0".
      const pe = Buffer.alloc(6)
      fs.readSync(fd, pe, 0, 6, head.readUInt32LE(0x3c))
      return { 0x8664: 'x64', 0xaa64: 'arm64', 0x014c: 'ia32', 0x01c4: 'armv7l' }[pe.readUInt16LE(4)] ?? null
    }
    return null
  } finally {
    fs.closeSync(fd)
  }
}

/** Every .node file under `dir`, except the per-platform `prebuilds/` folders
 *  some packages carry for all architectures at once (the loader picks one). */
function nativeModules(dir) {
  const found = []
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'prebuilds') walk(full)
      } else if (entry.name.endsWith('.node')) found.push(full)
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return found
}

/** node-datachannel as installed: its directory, wherever pnpm put it. */
function installedDatachannel(projectDir) {
  const store = path.join(projectDir, 'node_modules', '.pnpm')
  const dirs = fs
    .readdirSync(store)
    .filter((n) => n.startsWith('node-datachannel@'))
    .map((n) => path.join(store, n, 'node_modules', 'node-datachannel'))
    .filter((d) => fs.existsSync(path.join(d, 'package.json')))
  if (dirs.length !== 1) throw new Error(`after-pack: expected one installed node-datachannel, found ${dirs.length}`)
  return dirs[0]
}

/** Download node-datachannel's prebuilt binary for a platform and architecture,
 *  the same way its own install script does, and return the file's path. */
function fetchDatachannel(projectDir, platform, arch) {
  const pkgDir = installedDatachannel(projectDir)
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'souspli-datachannel-'))
  fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(work, 'package.json'))
  const bin = createRequire(path.join(pkgDir, 'package.json')).resolve('prebuild-install/bin.js')
  execFileSync(process.execPath, [bin, '-r', 'napi', '--platform', platform, '--arch', arch], { cwd: work, stdio: 'inherit' })
  const out = path.join(work, 'build', 'Release', 'node_datachannel.node')
  if (!fs.existsSync(out)) throw new Error(`after-pack: no node-datachannel prebuild for ${platform}-${arch}`)
  return out
}

/** Make the packed app's native modules match `arch`. `fetch` is replaceable
 *  for tests. Returns what was replaced, and the optional modules left for
 *  another architecture. Throws when a required one is missing or wrong. */
function fixNativeModules({ resourcesDir, projectDir, platform, arch, fetch = fetchDatachannel }) {
  const unpacked = path.join(resourcesDir, 'app.asar.unpacked')
  const modules = path.join(unpacked, 'node_modules')
  for (const rel of REQUIRED) {
    if (!fs.existsSync(path.join(modules, rel))) throw new Error(`after-pack: ${rel} is missing from the packed app`)
  }
  if (arch === 'universal') return { replaced: [], optional: [] }

  const replaced = []
  const datachannel = path.join(modules, REQUIRED[1])
  const had = binaryArch(datachannel)
  if (had !== arch) {
    fs.copyFileSync(fetch(projectDir, platform, arch), datachannel)
    replaced.push({ file: datachannel, had, now: binaryArch(datachannel) })
  }

  const wrong = nativeModules(unpacked)
    .map((file) => ({ file, rel: path.relative(modules, file), has: binaryArch(file) }))
    .filter((m) => m.has !== arch && m.has !== 'universal')
  const fatal = wrong.filter((m) => REQUIRED.includes(m.rel))
  if (fatal.length > 0) {
    const list = fatal.map((m) => `  ${m.rel} is ${m.has ?? 'unrecognised'}`).join('\n')
    throw new Error(`after-pack: native modules not built for ${platform}-${arch}:\n${list}`)
  }
  return { replaced, optional: wrong.map((m) => ({ file: m.rel, has: m.has })) }
}

async function afterPack(context) {
  const platform = context.electronPlatformName // darwin | win32 | linux
  const arch = ARCH_NAMES[context.arch]
  const resourcesDir =
    platform === 'darwin'
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources')
  const { replaced, optional } = fixNativeModules({ resourcesDir, projectDir: context.packager.projectDir, platform, arch })
  for (const r of replaced) console.log(`  • after-pack: node-datachannel was ${r.had}, replaced with the ${r.now} prebuild for ${platform}-${arch}`)
  if (replaced.length === 0) console.log(`  • after-pack: required native modules match ${platform}-${arch}`)
  for (const o of optional) console.log(`  • after-pack: optional ${o.file} is ${o.has ?? 'unrecognised'}, not ${arch}: it will not load, and its caller falls back`)
}

module.exports = afterPack
module.exports.default = afterPack
module.exports.binaryArch = binaryArch
module.exports.nativeModules = nativeModules
module.exports.fixNativeModules = fixNativeModules
module.exports.fetchDatachannel = fetchDatachannel
