import { app, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import type { ProofPackage, ProveRequest } from './prove.js'
import type { ProveWorkerMessage } from './prove-worker.js'

export type { ProofPackage, ProveRequest } from './prove.js'

// ── Prover service — the trusted side of making passport proofs ─────────────
//
// Hands a passport reading to the isolated worker (prove-worker.ts) and returns
// the proof package it makes. One at a time: each run is a process holding more
// than a gigabyte for about half a minute.

const WORKER = join(__dirname, 'prove-worker.js')
// Half a minute on a desktop of 2020; a slow laptop on battery gets ten times that.
const WORKER_TIMEOUT_MS = 10 * 60_000

/** Where the circuits, reference string and registries are (see prove.ts). */
export function provingAssetsDir(): string {
  // TEST-ONLY override, like the other SHELL_* paths.
  if (process.env.SHELL_PROVING_DIR) return process.env.SHELL_PROVING_DIR
  return app.isPackaged ? join(process.resourcesPath, 'proving') : join(__dirname, '../../../proving-assets')
}

export interface ProveProgress {
  done: number
  total: number
  name: string
}

export class ProverService {
  private queue: Promise<unknown> = Promise.resolve()
  private nextId = 1

  /**
   * `testRegistry` is a file holding one certificate registry to try after the
   * shipped ones. TEST-ONLY: the end-to-end suite proves passports of a made-up
   * state (SHELL_PROVING_TEST_REGISTRY). Nothing in the app sets it.
   */
  constructor(
    private readonly testRegistry: string | undefined = process.env.SHELL_PROVING_TEST_REGISTRY || undefined,
    private readonly workerPath: string = WORKER
  ) {}

  /** A proof package, or { error } in words for the person holding the passport. Never throws. */
  prove(request: ProveRequest, onProgress?: (p: ProveProgress) => void): Promise<ProofPackage | { error: string }> {
    const turn = this.queue.catch(() => {}).then(() => this.run(request, onProgress))
    this.queue = turn
    return turn
  }

  private run(request: ProveRequest, onProgress?: (p: ProveProgress) => void): Promise<ProofPackage | { error: string }> {
    const id = this.nextId++
    return new Promise((resolve) => {
      let child: UtilityProcess
      try {
        child = utilityProcess.fork(this.workerPath, [], { serviceName: 'prove-worker' })
      } catch {
        resolve({ error: 'the prover could not be started' })
        return
      }
      let settled = false
      const done = (result: ProofPackage | { error: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          child.kill()
        } catch {
          /* already gone */
        }
        resolve(result)
      }
      const timer = setTimeout(() => done({ error: 'making the proofs took too long and was stopped' }), WORKER_TIMEOUT_MS)
      child.on('message', (msg: ProveWorkerMessage) => {
        if (!msg || msg.id !== id) return
        if ('step' in msg) onProgress?.(msg.step)
        else if ('package' in msg) done(msg.package)
        else done({ error: msg.error })
      })
      // Out of memory lands here: the proofs need about 1.5 GB free.
      child.on('exit', () => done({ error: 'the prover stopped before it finished (it needs about 1.5 GB of free memory)' }))
      child.on('spawn', () => child.postMessage({ id, request, assetsDir: provingAssetsDir(), testRegistry: this.testRegistry }))
    })
  }
}
