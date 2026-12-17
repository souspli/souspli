// ── Words most people would rather not meet unasked ──────────────────────────
//
// A short list, not a judgment. What it matches is folded, one tap from being
// read, and never dropped; an app that asks for it (deps.ts) also declines to
// post it. Ordinary swearing is not here, nor words with an innocent everyday
// meaning: a filter that folds "a chink in the armour" teaches people to turn
// it off. It knows English only, and anyone determined will get around it.
// Blocking, reporting and moderators are for them.

const WORDS = [
  // Slurs
  'nigger', 'nigga', 'faggot', 'kike', 'spic', 'gook', 'wetback', 'raghead', 'towelhead', 'sandnigger', 'tranny', 'shemale', 'paki', 'retard', 'retarded',
  // Sexually explicit
  'cunt', 'blowjob', 'cumshot', 'gangbang', 'deepthroat', 'bukkake', 'handjob', 'rimjob', 'cumslut',
  // Telling someone to die
  'kys'
]
const PHRASES = [
  'kill yourself', 'kill urself', 'hang yourself', 'i will kill you', 'ill kill you', 'im going to kill you', 'i will rape you', 'ill rape you',
  'hope you die', 'hope you get raped', 'gas the jews', 'heil hitler', 'child porn', 'kiddie porn'
]

const LISTED = new Set(WORDS.flatMap((w) => [w, `${w}s`, w.endsWith('y') ? `${w.slice(0, -1)}ies` : `${w}z`]))

const STAND_INS: Record<string, string> = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i', '|': 'i',
  // Cyrillic letters drawn like Latin ones
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i', к: 'k', ѕ: 's'
}

/** The words of a text as they sound, with the usual disguises taken off. */
function plainWords(text: string): string[] {
  const words = text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}\p{Cf}'’]/gu, '')
    // Marks that stand for a letter do so only inside a word: "no!" is "no".
    .replace(/(?<=[\p{L}\p{N}])[@$!|](?=[\p{L}\p{N}])|[@$](?=\p{L})/gu, (c) => STAND_INS[c]!)
    .replace(/[013457аеорсхуікѕ]/gu, (c) => STAND_INS[c]!)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  // Spelled out, l i k e this: three or more lone letters are one word.
  const out: string[] = []
  for (let i = 0; i < words.length; ) {
    let j = i
    while (j < words.length && words[j]!.length === 1) j++
    if (j - i >= 3) {
      out.push(words.slice(i, j).join(''))
      i = j
    } else out.push(words[i++]!)
  }
  return out
}

/** Whether any of these says something on the list. */
export function rough(...texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => {
    if (!t) return false
    const words = plainWords(t)
    // A letter held down: "wooord" is tried as "woord" and as "word".
    const said = (w: string): boolean => LISTED.has(w) || LISTED.has(w.replace(/(.)\1{2,}/gu, '$1$1')) || LISTED.has(w.replace(/(.)\1{2,}/gu, '$1'))
    if (words.some(said)) return true
    const line = ` ${words.join(' ')} `
    return PHRASES.some((p) => line.includes(` ${p} `))
  })
}
