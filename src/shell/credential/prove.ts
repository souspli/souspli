import { sha256 } from '@noble/hashes/sha2.js'
import { fromHex, toBase64, toHex } from './bytes.js'
import { PACKAGE_FORMAT } from './proof.js'
import assets from './proving-assets.json'

// ── Making passport proofs, in the app ───────────────────────────────────────
//
// The other half of proof.ts: from a passport reading (the reader app's file)
// to a proof package bound to one address and one scope. It is the same chain
// nfcid's zk/package.sh makes -- zkPassport's circuits, proved with UltraHonk --
// run here so that nobody needs a toolchain to join a forum or cast a vote.
//
// What it makes is the six-proof format (souspli-passport-proof/1), not the
// single wrapped proof. Wrapping means proving a circuit of 4.5 million gates,
// which needs more memory than WebAssembly can address, and this app runs its
// proof system as WebAssembly on purpose (see bb.ts). The six proofs are about
// 120 KB together where the one is 20; that is why proof letters and ballot
// votes have a larger relay allowance (nostr/event.ts).
//
// Runs only in a prove worker: this module reads a passport, so whatever runs
// it holds no keys and is ended when it has answered. Nothing here touches the
// network. The circuits, the reference string and the certificate registries
// are files shipped with the app, each checked against the hash in
// proving-assets.json before it is used.
//
// Nothing here is Node's: the phone app runs this same module in a web worker.
// Where the files are read from and how many threads there are is the caller's
// to say (ProveOptions).

export interface ProveRequest {
  /** The reading: DG1 and EF.SOD as the chip gave them. */
  dg1: Uint8Array
  sod: Uint8Array
  /** The Souspli address the proofs are bound to: 0x and 40 hex. */
  address: string
  /** What the nullifier is scoped to: one passport, one nullifier per scope. */
  scope: string
  subscope?: string
  minAge?: number
  nationalityIn?: string[]
}

export interface ProofPackage {
  format: typeof PACKAGE_FORMAT
  address: string
  scope: string
  subscope: string
  claims: { minAge?: number; nationalityIn?: string[] }
  proofs: { name: string; circuit: string; vkHash: string; publicInputs: string[]; proof: string }[]
}

/** A certificate registry in zkPassport's packaged form. Only what is read here is typed. */
export interface Registry {
  root: string
  certificates: unknown[]
}

export interface ProveOptions {
  /** One of the shipped files, by its name in proving-assets.json. Its bytes
   *  are checked here, so where they come from needs no trust. */
  readAsset: (name: string) => Uint8Array | Promise<Uint8Array>
  /** How many threads the proof system may use. One when not given. */
  threads?: number
  /** TEST-ONLY registries tried after the shipped ones (a made-up state's). */
  extraRegistries?: Registry[]
  /** Called before each proof: which one, of how many. */
  onStep?: (done: number, total: number, name: string) => void
}

/** What went wrong, in words fit for the person holding the passport. */
export class ProveError extends Error {}

const TARGET = { verifierTarget: 'noir-recursive' } as const
// [x]₂ of the Aztec Ignition ceremony: the same constant bb.ts carries.
const SRS_G2 =
  '0118c4d5b837bcc2bc89b5b398b5974e9f5944073b32078b7e231fec938883b0' +
  '260e01b251f6f1c7e7ff4e580791dee8ea51d87a358e038b4efe30fac09383c1' +
  '22febda3c0c0632a56475b4214e5615e11e6dd3f96e6cea2854a87d4dacc5e55' +
  '04fc6369f7110fe3d25156c1bb9a72859cf2a04641f99ba4ee413c80da6a5fe4'

const FILES = assets.files as Record<string, string>

/** A shipped file, refused unless it is byte for byte the one this build was made with. */
async function asset(read: ProveOptions['readAsset'], name: string): Promise<Uint8Array> {
  const want = FILES[name]
  if (!want) throw new ProveError(`this version of Souspli has no ${name}`)
  let bytes: Uint8Array
  try {
    bytes = await read(name)
  } catch {
    throw new ProveError('this copy of Souspli was built without the files proving needs')
  }
  if (toHex(sha256(bytes)) !== want) throw new ProveError(`${name} is not the file this version of Souspli was built with`)
  return bytes
}
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

/** EF.SOD is `77 len ContentInfo`; zkPassport's reader wants the bare ContentInfo. */
function unwrapSod(b: Uint8Array): Uint8Array {
  if (b[0] !== 0x77 || b.length < 4) throw new ProveError('that is not a passport reading (EF.SOD does not start with tag 77)')
  let i = 1
  let len = b[i++]!
  if (len & 0x80) {
    const n = len & 0x7f
    if (n < 1 || n > 3) throw new ProveError('that is not a passport reading')
    len = 0
    for (let k = 0; k < n; k++) len = (len << 8) | b[i++]!
  }
  if (i + len > b.length) throw new ProveError('that is not a passport reading (EF.SOD is cut short)')
  return b.subarray(i, i + len)
}

/** "rsaPSS" -> pss, "sha256WithRSAEncryption" -> pkcs. */
function rsaScheme(name: unknown, what: string): 'pss' | 'pkcs' {
  const n = String(name ?? '').toLowerCase()
  if (n.includes('pss')) return 'pss'
  if (n.includes('rsa')) return 'pkcs'
  throw new ProveError(`${what} is signed with ${n || 'an unknown algorithm'}; Souspli can only prove RSA-signed passports so far`)
}

/** A random field element (248 bits, below the BN254 modulus). */
const salt = (): bigint => BigInt('0x' + toHex(crypto.getRandomValues(new Uint8Array(31))))
const lower = (v: unknown): string => String(v).toLowerCase().replace('-', '')

export async function provePackage(req: ProveRequest, opts: ProveOptions): Promise<ProofPackage> {
  if (!/^0x[0-9a-f]{40}$/.test(req.address)) throw new ProveError('bad address')
  const { minAge, nationalityIn } = req
  if (minAge !== undefined && !(Number.isInteger(minAge) && minAge > 0 && minAge < 150)) throw new ProveError('bad minimum age')
  if (nationalityIn !== undefined && (nationalityIn.length === 0 || nationalityIn.some((c) => !/^[A-Z]{3}$/.test(c)))) throw new ProveError('bad country list')

  const zk = await import('@zkpassport/utils')
  const { Noir } = await import('@noir-lang/noir_js')
  const { Barretenberg, BackendType, UltraHonkBackend } = await import('@aztec-foundation/bb.js')

  // ── the passport ──
  let passport: any
  try {
    const reader = new zk.PassportReader()
    reader.loadPassport(zk.Binary.from(req.dg1), zk.Binary.from(unwrapSod(req.sod)))
    passport = reader.getPassportViewModel()
  } catch (e) {
    if (e instanceof ProveError) throw e
    throw new ProveError('that file could not be read as a passport')
  }

  // ── the state that signed it: each state is a registry of its own ──
  const shipped = Object.values(JSON.parse(text(await asset(opts.readAsset, 'registries.json'))) as Record<string, Registry>)
  let certs: Registry | undefined
  for (const r of [...shipped, ...(opts.extraRegistries ?? [])]) {
    if (await zk.getCscaForPassportAsync(passport.sod.certificate, r.certificates as any)) {
      certs = r
      break
    }
  }
  if (!certs) throw new ProveError('this passport is from a state Souspli has no certificates for yet')

  const dscSalt = salt()
  const idSalt = salt()
  const salts = { dg1Salt: salt(), expiryDateSalt: salt(), dg2HashSalt: salt(), privateNullifierSalt: salt() }
  const now = zk.getNowTimestamp()
  const scopeHash = zk.getServiceScopeHash(req.scope)
  const subscopeHash = req.subscope ? zk.getServiceSubscopeHash(req.subscope) : 0n
  // Nullifier secret 0: the plain nullifier, one per passport per scope.
  const disclosure = [salts, 0n, scopeHash, subscopeHash, now] as const

  // ── which circuits: the chain's depend on the passport's algorithms and key sizes ──
  const dscIn = (await zk.getDSCCircuitInputs(passport, dscSalt, certs as any)) as any
  const idIn = (await zk.getIDDataCircuitInputs(passport, dscSalt, idSalt)) as any
  if (!dscIn?.csc_pubkey || !idIn?.dsc_pubkey) throw new ProveError('this passport’s certificates are not RSA; Souspli can only prove RSA-signed passports so far')
  const tbs = zk.getTBSMaxLen(passport)
  const dsc = passport.sod.certificate
  const signer = passport.sod.signerInfo
  const dscCircuit = `sig_check_dsc_tbs_${tbs}_rsa_${rsaScheme(dsc.signatureAlgorithm?.name ?? dsc.tbs.signatureAlgorithm?.name, 'the document signer’s certificate')}_${dscIn.csc_pubkey.length * 8}_${lower(zk.getDSCSignatureAlgorithmHashAlgorithm(passport))}`
  const idCircuit = `sig_check_id_data_tbs_${tbs}_rsa_${rsaScheme(signer.signatureAlgorithm?.name, 'the passport’s data')}_${idIn.dsc_pubkey.length * 8}_${lower(zk.getSodSignatureAlgorithmHashAlgorithm(passport))}`
  const integrityCircuit = `data_check_integrity_sa_${lower(signer.digestAlgorithm)}_dg_${lower(passport.sod.encapContentInfo.eContent.hashAlgorithm)}`

  type Step = { name: string; circuit: string; inputs: () => Promise<any> }
  const steps: Step[] = [
    { name: 'dsc', circuit: dscCircuit, inputs: async () => dscIn },
    { name: 'id_data', circuit: idCircuit, inputs: async () => idIn },
    { name: 'integrity', circuit: integrityCircuit, inputs: () => zk.getIntegrityCheckCircuitInputs(passport, idSalt, salts) }
  ]
  if (minAge !== undefined) steps.push({ name: 'age', circuit: 'compare_age', inputs: () => zk.getAgeCircuitInputs(passport, { age: { gte: minAge } }, ...disclosure) })
  if (nationalityIn) {
    steps.push({ name: 'nationality', circuit: 'inclusion_check_nationality', inputs: () => zk.getNationalityInclusionCircuitInputs(passport, { nationality: { in: nationalityIn as any } }, ...disclosure) })
  }
  steps.push({ name: 'bind', circuit: 'bind', inputs: () => zk.getBindCircuitInputs(passport, { bind: { user_address: req.address } }, ...disclosure) })
  for (const s of steps) {
    if (!FILES[`circuits/${s.circuit}.json`]) throw new ProveError(`this passport needs a circuit this version of Souspli does not carry (${s.circuit})`)
  }

  // ── prove ──
  const g1 = await asset(opts.readAsset, 'g1.dat')
  const api = await Barretenberg.new({ backend: BackendType.Wasm, threads: Math.max(1, Math.min(opts.threads ?? 1, 16)), skipSrsInit: true })
  const proofs: ProofPackage['proofs'] = []
  try {
    await api.srsInitSrs({ pointsBuf: g1, numPoints: assets.points, g2Point: fromHex(SRS_G2) })
    for (const [i, step] of steps.entries()) {
      opts.onStep?.(i, steps.length, step.name)
      const program = JSON.parse(text(await asset(opts.readAsset, `circuits/${step.circuit}.json`))) as { abi: unknown; bytecode: string }
      const inputs = await step.inputs()
      if (!inputs) throw new ProveError(`this passport does not have what the ${step.name} proof needs`)
      let witness: Uint8Array
      try {
        ;({ witness } = await new Noir(program as any).execute(inputs))
      } catch {
        // The circuit's own assertion failed: the passport does not satisfy it.
        throw new ProveError(
          step.name === 'age'
            ? `this passport’s holder is not ${minAge} or over`
            : step.name === 'nationality'
              ? `this passport’s nationality is not one of ${nationalityIn!.join(', ')}`
              : `this passport does not pass the ${step.name} check (it may have expired, or its signatures do not hold)`
        )
      }
      const backend = new UltraHonkBackend(program.bytecode, api)
      const proof = await backend.generateProof(witness, TARGET)
      const vk = await backend.getVerificationKey(TARGET)
      proofs.push({
        name: step.name,
        circuit: step.circuit,
        vkHash: toHex(sha256(vk)),
        publicInputs: proof.publicInputs,
        proof: toBase64(proof.proof)
      })
    }
    opts.onStep?.(steps.length, steps.length, 'done')
  } finally {
    await api.destroy().catch(() => undefined)
  }

  return {
    format: PACKAGE_FORMAT,
    address: req.address,
    scope: req.scope,
    subscope: req.subscope ?? '',
    claims: { ...(minAge !== undefined ? { minAge } : {}), ...(nationalityIn ? { nationalityIn } : {}) },
    proofs
  }
}
