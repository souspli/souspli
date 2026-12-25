import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { openBackend } from '../../src/shell/credential/bb.js'
import { verifyProofPackage, type ProofBackend, type ProofPins } from '../../src/shell/credential/proof.js'
import { provePackage, ProveError, type ProveRequest } from '../../src/shell/credential/prove.js'
import shipped from '../../src/shell/credential/pins.json'

// The in-app prover, end to end on a SYNTHETIC passport (test/passport-fixtures):
// what it makes must satisfy the app's own verifier, under the app's own keys.
// Proving is the slow part of the suite: each package is six proofs.

const ASSETS = process.env.SOUSPLI_PROVING_ASSETS ?? join(__dirname, '..', '..', 'proving-assets')
const FX = join(__dirname, '..', 'passport-fixtures', 'a')
const load = (name: string): Record<string, any> => JSON.parse(readFileSync(join(FX, name), 'utf8'))
const registry = load('registry.json')
const pins: ProofPins = { ...shipped, roots: [{ name: 'fixture registry', root: load('pins.json').registryRoot }] }
const readAsset = (name: string): Uint8Array => new Uint8Array(readFileSync(join(ASSETS, name)))
const ADDRESS = '0x' + '11'.repeat(20)

const reading = (): Pick<ProveRequest, 'dg1' | 'sod'> => {
  const files = load('export.json').files
  return { dg1: new Uint8Array(Buffer.from(files.DG1, 'base64')), sod: new Uint8Array(Buffer.from(files['EF.SOD'], 'base64')) }
}
const prove = (over: Partial<ProveRequest>, steps?: string[]) =>
  provePackage({ ...reading(), address: ADDRESS, scope: 'souspli:test', ...over }, { readAsset, threads: availableParallelism(), extraRegistries: [registry as any], onStep: (_i, _n, name) => steps?.push(name) })

describe.skipIf(!existsSync(join(ASSETS, 'g1.dat')))('proving in the app', () => {
  let backend: ProofBackend & { close(): Promise<void> }
  beforeAll(async () => {
    process.env.CRS_PATH = '/nonexistent/souspli-test-crs'
    backend = await openBackend()
  }, 60_000)
  afterAll(async () => {
    await backend?.close()
  })

  it('makes a package the verifier accepts, with the claims asked for', async () => {
    const steps: string[] = []
    const pkg = await prove({ minAge: 18, nationalityIn: ['AUS', 'NZL'] }, steps)
    expect(steps).toEqual(['dsc', 'id_data', 'integrity', 'age', 'nationality', 'bind', 'done'])
    expect(pkg.proofs.map((p) => p.name)).toEqual(['dsc', 'id_data', 'integrity', 'age', 'nationality', 'bind'])
    const result = await verifyProofPackage(pkg, pins, ADDRESS, Date.now(), backend)
    expect(result).toMatchObject({ status: 'verified', facts: { minAge: 18, nationalityIn: ['AUS', 'NZL'], scope: 'souspli:test', anchor: 'fixture registry' } })
    // Bound to that address and no other.
    expect(await verifyProofPackage(pkg, pins, '0x' + '22'.repeat(20), Date.now(), backend)).toMatchObject({ status: 'invalid' })
  }, 300_000)

  it('refuses a claim the passport does not meet, in words', async () => {
    await expect(prove({ nationalityIn: ['CAN'] })).rejects.toThrow(/nationality is not one of CAN/)
    await expect(prove({ minAge: 99 })).rejects.toThrow(/not 99 or over/)
  }, 300_000)

  it('refuses a passport from a state it has no certificates for', async () => {
    await expect(provePackage({ ...reading(), address: ADDRESS, scope: 's' }, { readAsset, threads: availableParallelism() })).rejects.toThrow(ProveError)
  }, 120_000)

  it('refuses a file that is not a reading', async () => {
    await expect(prove({ sod: new Uint8Array([1, 2, 3, 4]) })).rejects.toThrow(/not a passport reading/)
  })
})
