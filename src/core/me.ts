import { toHex as hex } from '../format/index.js'
import type { CoreContext } from './deps.js'

export type Me = ReturnType<typeof createMe>

export function createMe({ library, keyring }: CoreContext) {
  /** Keys reachable from YOUR key by vouches. Recomputed per call: the graph
   *  is small, and a stale tribe is worse than a cheap walk. */
  function myTribe(): Map<string, { hops: number; via: string[] }> {
    return library.tribe(keyring.signer.scheme, myKeyHex())
  }

  /** Your own author key, as the library stores it. */
  const myKeyHex = (): string => hex(keyring.identity.address).toLowerCase()

  return { myTribe, myKeyHex }
}
