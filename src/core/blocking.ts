import { HEX64, type CoreContext } from './deps.js'
import type { Me } from './me.js'

// ── What you would rather not see ────────────────────────────────────────────
//
// Yours alone, and only here: nothing is signed, nothing is sent, and nobody
// is told. It decides what the forum SHOWS you. The letters themselves stay in
// the library, so a block can be taken back and everything is where it was.

export type Blocking = ReturnType<typeof createBlocking>

export function createBlocking({ library, keyring, notifyFeedChanged }: CoreContext, { myKeyHex }: Me) {
  const authorOf = (envelopeHash: unknown): { scheme: string; key: string } | null => {
    const row = typeof envelopeHash === 'string' && HEX64.test(envelopeHash) ? library.get(envelopeHash) : null
    return row ? { scheme: row.authorScheme, key: row.authorKey } : null
  }

  /** Block whoever signed this letter. Named by a letter, not by a key, so the
   *  one blocked is the one whose words were on the screen. `name` is what they
   *  called themselves at the time: a list of bare addresses could not be read
   *  back by anyone wanting to undo one. */
  function blockAuthor(envelopeHash: unknown, name: unknown): Record<string, unknown> {
    const author = authorOf(envelopeHash)
    if (!author) return { error: 'that letter is not in your library' }
    if (author.scheme === keyring.signer.scheme && author.key === myKeyHex()) return { error: 'that is you' }
    library.blockAuthor(author.scheme, author.key, typeof name === 'string' ? name : '', Date.now())
    notifyFeedChanged()
    return { blocked: author.key }
  }

  function unblockAuthor(scheme: unknown, key: unknown): void {
    if (typeof scheme !== 'string' || typeof key !== 'string') return
    library.unblockAuthor(scheme, key)
    notifyFeedChanged()
  }

  /** Put one letter out of sight, whoever wrote it. */
  function hideLetter(envelopeHash: unknown): Record<string, unknown> {
    if (!authorOf(envelopeHash)) return { error: 'that letter is not in your library' }
    library.hideLetter(String(envelopeHash), Date.now())
    notifyFeedChanged()
    return { hidden: envelopeHash }
  }

  function showHiddenLetters(): void {
    library.showHiddenLetters()
    notifyFeedChanged()
  }

  /** For the place where all this can be undone. */
  function blockList(): Record<string, unknown> {
    return { authors: library.blockedAuthors(), hiddenLetters: library.hiddenLetters().size }
  }

  /** Read once per listing, not once per row. */
  function sight(): Sight {
    const authors = new Set(library.blockedAuthors().map((a) => `${a.scheme}:${a.key}`))
    const letters = library.hiddenLetters()
    return {
      clear: authors.size === 0 && letters.size === 0,
      blocked: (scheme, key) => authors.has(`${scheme}:${key}`),
      gone: (r) => (authors.has(`${r.authorScheme}:${r.authorKey}`) ? 'blocked' : letters.has(r.envelopeHash) ? 'hidden' : null)
    }
  }

  return { blockAuthor, unblockAuthor, hideLetter, showHiddenLetters, blockList, sight }
}

export interface Sight {
  /** Nothing is blocked or hidden. */
  clear: boolean
  blocked(scheme: string, key: string): boolean
  gone(row: { envelopeHash: string; authorScheme: string; authorKey: string }): 'blocked' | 'hidden' | null
}
