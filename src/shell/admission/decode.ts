import {
  admitBundle,
  decodeEnvelope,
  decodeManifest,
  isSealed,
  parseBundle,
  type AdmissionResult,
  type BundleLimits,
  type BundleSource,
  type Unsealer
} from '../../format/index.js'

// ── The two halves of admission ──────────────────────────────────────────────
// `decodeStructure` is the half that meets hostile bytes. It belongs somewhere
// disposable that holds no keys: a utilityProcess on the desktop (worker.ts), a
// Web Worker on a phone. `verifyDecoded` is the half that needs the keys, and
// only ever sees what the first half let through.

/** A decoded bundle, as it crosses back between the two. */
export interface Decoded {
  source: {
    envelope: Uint8Array
    manifest?: Uint8Array
    program?: Uint8Array
    manifestEnc?: Uint8Array
    programEnc?: Uint8Array
    blobs: [string, Uint8Array][]
  }
  sealed: boolean
}

/** Throws on anything malformed, non-canonical or over a limit. */
export function decodeStructure(raw: Uint8Array, lim: BundleLimits): Decoded {
  // parseBundle enforces the raw-size cap and the tar caps (per-entry, total,
  // count) — a tar-bomb is refused here, in isolation.
  const { blobs, ...members } = parseBundle(raw, lim)

  // Structurally decode + validate canonical form on hostile input, in this
  // process. Sealed envelopes can't be decoded without the key, so only the
  // Sealed structure is validated (parseBundle + isSealed peek); public
  // envelopes and manifests are fully canonical-validated here.
  const sealed = isSealed(members.envelope, lim)
  if (!sealed) {
    decodeEnvelope(members.envelope, lim) // throws on malformed / non-canonical
    if (members.manifest) decodeManifest(members.manifest, lim)
  }
  return { source: { ...members, blobs: [...blobs.entries()] }, sealed }
}

/** Signature verification and unsealing. Never throws: every way of failing
 *  is one of the four outcomes (§1.5). */
export function verifyDecoded(decoded: Decoded, limits: BundleLimits, unsealer?: Unsealer, external?: ReadonlySet<string>): AdmissionResult {
  const { blobs, ...members } = decoded.source
  const source: BundleSource = { ...members, blobs: new Map(blobs) }
  try {
    return admitBundle(source, { limits, ...(unsealer ? { unsealer } : {}), ...(external ? { external } : {}) })
  } catch (e) {
    // admitBundle is written to return outcomes, not throw; treat any escape
    // as a rejection rather than crashing the shell.
    return { status: 'invalid', reason: `admission error: ${(e as Error).message}` }
  }
}
