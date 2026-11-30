// The files the in-app passport prover needs: zkPassport's circuits, the part
// of the BN254 reference string they need, and the certificate registries.
// About 46 MB of bytes that never change for a given circuits release, so they
// are not in this repository; what IS here is the SHA-256 of each
// (src/shell/credential/proving-assets.json), which the app checks again every
// time it reads one. Where the bytes come from therefore needs no trust.
//
//   node scripts/proving-assets.mjs            fetch what is missing, verify everything
//   node scripts/proving-assets.mjs --check    verify only; exit 1 if anything is missing or wrong
//
// They are made by `zk/app-assets.sh` in the NFC ID tools (souspli/nfcid) and
// published as a release there, which is where this fetches them from. A
// release holds flat names, so `circuits/x.json` is fetched as `x.json`.
// SOUSPLI_PROVING_ASSETS_URL names another base address serving the same names;
// files copied into ./proving-assets by hand work just as well.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = process.env.SOUSPLI_PROVING_ASSETS ?? join(ROOT, 'proving-assets')
// Goes with proving-assets.json: a new set of files is a new release and a new manifest.
const RELEASE = 'https://github.com/souspli/nfcid/releases/download/proving-assets-0.23.0-1'
const BASE = (process.env.SOUSPLI_PROVING_ASSETS_URL || RELEASE).replace(/\/+$/, '')
const checkOnly = process.argv.includes('--check')
const { files } = JSON.parse(readFileSync(join(ROOT, 'src/shell/credential/proving-assets.json'), 'utf8'))
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

let bad = 0
for (const [name, want] of Object.entries(files)) {
  const path = join(DIR, name)
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) === want) continue
    console.error(`${name}: not the file this version was built with`)
    bad++
    continue
  }
  if (checkOnly) {
    console.error(`${name}: missing`)
    bad++
    continue
  }
  const res = await fetch(`${BASE}/${name.split('/').pop()}`)
  const bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null
  if (!bytes || sha256(bytes) !== want) {
    console.error(`${name}: ${res.ok ? 'the download is not the file this version was built with' : `could not be fetched (${res.status})`}`)
    bad++
    continue
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.part`, bytes)
  renameSync(`${path}.part`, path)
  console.log(`${name}: fetched`)
}
if (bad) {
  console.error(`\n${bad} of ${Object.keys(files).length} proving files are missing or wrong in ${DIR}.\nSee docs/how/develop/building.md ("The proving files").`)
  process.exit(1)
}
console.log(`proving files: all ${Object.keys(files).length} present and verified in ${DIR}`)
