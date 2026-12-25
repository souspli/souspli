import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { ProveError, provePackage, type ProofPackage, type ProveRequest, type Registry } from './prove.js'

// ── Prove worker — reads a passport and makes proofs, in isolation ──────────
//
// The one process that sees a passport's data on its way to becoming proofs.
// It holds no keys, is forked for one request and killed after, and has well
// over a gigabyte of WebAssembly memory for half a minute -- none of which the
// shell's own process should carry. What leaves it is a proof package (public
// by design) or a sentence saying why there is none.

type Request = { id: number; request: ProveRequest; assetsDir: string; testRegistry?: string }
export type ProveWorkerMessage =
  | { id: number; step: { done: number; total: number; name: string } }
  | { id: number; package: ProofPackage }
  | { id: number; error: string }

const parentPort = (process as unknown as { parentPort: import('electron').MessagePortMain }).parentPort

parentPort.on('message', (event: { data: Request }) => {
  const { id, request, assetsDir, testRegistry } = event.data
  let extraRegistries: Registry[] = []
  try {
    if (testRegistry) extraRegistries = [JSON.parse(readFileSync(testRegistry, 'utf8')) as Registry]
  } catch {
    /* a test registry that cannot be read is no registry */
  }
  provePackage(request, {
    readAsset: (name) => new Uint8Array(readFileSync(join(assetsDir, name))),
    threads: availableParallelism(),
    extraRegistries,
    onStep: (done, total, name) => parentPort.postMessage({ id, step: { done, total, name } } satisfies ProveWorkerMessage)
  }).then(
    (pkg) => parentPort.postMessage({ id, package: pkg } satisfies ProveWorkerMessage),
    // Only a ProveError's words are meant for a person. Anything else could
    // quote the data it choked on, so it is replaced.
    (e) => parentPort.postMessage({ id, error: e instanceof ProveError ? e.message : 'the proofs could not be made' } satisfies ProveWorkerMessage)
  )
})
