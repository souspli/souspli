// What a checked passport proof says. On its own so that code which only READS
// a verdict (gate.ts, src/core) does not bring along the code that reaches one.

export interface ProofFacts {
  /** The holder is at least this old on `provedAt`. Absent when no age was proved. */
  minAge?: number
  /** The holder's nationality is one of these. Absent when none was proved. */
  nationalityIn?: string[]
  /** What the nullifier is scoped to, as the letter states it (and the proofs confirm). */
  scope: string
  subscope: string
  /** One value per passport per scope: the same passport proving twice in a scope shows the same one. */
  nullifier: string
  /** The date the proofs were made for, unix seconds. The passport was unexpired then. */
  provedAt: number
  /** Which pinned certificate registry the passport chains to. */
  anchor: string
}
