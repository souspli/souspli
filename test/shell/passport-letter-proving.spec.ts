import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, ethSigner, fromHex, jsToCbor, type ShellHandle } from './helpers.js'
import { buildSealedBundle } from '../../src/format/index.js'
import { ballotBundle, ballotHash } from './ballot-fixture.js'
import { gatedGroupBundle } from './gated-group.js'

// ── Proofs from a Passport letter ────────────────────────────────────────────
// A Passport letter holds the same two files a reading does. So where the app
// asks for a reading file, a Passport letter already in the library will do:
// your own, or one someone sent you privately. Here it is sent, sealed, by an
// "issuer" -- nothing of the passport ever exists as a file on this machine.
//
// The passport is the synthetic one of in-app-proving.spec.ts; the app is told
// about its made-up state both as a certificate (so the letter verifies and
// can be named in the list) and as a registry (so it can be proved from).

const FX = join(__dirname, '..', 'passport-fixtures', 'a')
const ASSETS = join(__dirname, '..', '..', 'proving-assets')
const READING = JSON.parse(readFileSync(join(FX, 'export.json'), 'utf8')) as { files: { DG1: string; 'EF.SOD': string } }
const ROOT = JSON.parse(readFileSync(join(FX, 'pins.json'), 'utf8')).registryRoot as string
const ANCHOR = readFileSync(join(FX, 'trust', 'csca.pem'), 'utf8').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
const ENV = { SHELL_PASSPORT_TEST_ROOT: ROOT, SHELL_PASSPORT_TEST_ANCHOR: ANCHOR, SHELL_PROVING_TEST_REGISTRY: join(FX, 'registry.json'), SHELL_PROVING_DIR: ASSETS }
const ISSUER = new Uint8Array(32).fill(9)
const PROGRAM = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'passport.html')))

test.skip(!existsSync(join(ASSETS, 'g1.dat')), 'the proving assets are not here (see docs/how/develop/building.md)')

let shell: ShellHandle
let letter: string

const call = <T>(fn: string, ...args: unknown[]): Promise<T> =>
  shell.app.evaluate(
    async (electron, a) => (await (electron.app as unknown as { __shell: Record<string, (...x: unknown[]) => unknown> }).__shell[a.fn]!(...a.args)) as never,
    { fn, args }
  )
const chromeEval = <T>(js: string): Promise<T> =>
  shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
const text = (testId: string): Promise<string> => chromeEval(`document.querySelector('[data-testid=${testId}]')?.textContent ?? ''`)
const click = (testId: string): Promise<void> => chromeEval(`document.querySelector('[data-testid=${testId}]').click()`)

test.beforeAll(async () => {
  test.setTimeout(120_000)
  shell = await launchShell({ extraEnv: ENV })
  // The issuer's Passport letter, sealed to this identity.
  const me = fromHex((await shell.identity()).nostrPubkey)
  const sealed = await buildSealedBundle(ethSigner(ISSUER), [me], { program: PROGRAM, type: 'passport', args: jsToCbor({ dg1: READING.files.DG1, sod: READING.files['EF.SOD'] }) })
  const got = await shell.ingest(sealed)
  expect(got.status).toBe('valid')
  letter = got.envelopeHash as string
})
test.afterAll(async () => {
  await shell?.close()
})
test.beforeEach(() => test.setTimeout(300_000))

test('the library’s Passport letters are offered, named by what the app itself checked', async () => {
  // A letter that is not a passport is not offered, and is refused if named anyway.
  const group = await shell.ingest(await gatedGroupBundle())
  await expect
    .poll(async () => await call<Record<string, unknown>[]>('passportLetters'), { timeout: 60_000 })
    .toMatchObject([{ envelopeHash: letter, mine: false, checked: 'verified', holder: 'JOHNNY SILVERHAND', issuingState: 'AUS', documentNumber: 'PA1234567', expired: false }])
  expect((await call<{ error?: string }>('joinWithReading', group.envelopeHash, `letter:${group.envelopeHash as string}`)).error).toBe('that is not a Passport letter in your library')
  expect((await call<{ error?: string }>('joinWithReading', group.envelopeHash, `letter:${'ab'.repeat(32)}`)).error).toBe('that is not a Passport letter in your library')
})

test('joining a gated forum from a Passport letter: no file is chosen, and the proof letter is drafted', async () => {
  const root = (await shell.ingest(await gatedGroupBundle())).envelopeHash as string
  await chromeEval(`window.__shellChrome.openForum(${JSON.stringify(root)})`)
  await click('forum-join')
  await expect.poll(() => chromeEval<number>(`document.querySelectorAll('[data-testid=join-proof-letter] option').length`), { timeout: 15_000 }).toBe(2)
  expect(await chromeEval<string>(`document.querySelectorAll('[data-testid=join-proof-letter] option')[1].textContent`)).toContain('JOHNNY SILVERHAND, AUS, PA1234567')
  // Nothing chosen yet: said, and nothing started.
  await click('join-proof-make')
  expect(await text('join-proof-error')).toBe('Choose your passport reading.')

  await chromeEval(`(() => { const s = document.querySelector('[data-testid=join-proof-letter]'); s.value = ${JSON.stringify(letter)}; s.dispatchEvent(new Event('change')) })()`)
  await click('join-proof-make')
  await expect.poll(() => text('join-proof-error'), { timeout: 30_000 }).toMatch(/Making proof \d of 6/)
  await expect.poll(() => chromeEval<boolean>(`!document.querySelector('[data-testid=join-proof-modal]')`), { timeout: 240_000 }).toBe(true)
  const draft = (await shell.drafts()).find((d) => d.type === 'passport-proof')
  expect(draft).toBeTruthy()
  const args = draft!.args as Record<string, any>
  expect(args).toMatchObject({ inGroup: root, scope: `souspli:group:${root}`, address: `0x${(await shell.identity()).address}`, claims: { minAge: 18, nationalityIn: ['AUS', 'NZL'] } })
  // The passport itself is not in the proof letter.
  expect(JSON.stringify(args)).not.toContain(READING.files.DG1)
})

test('voting from a Passport letter: cast and counted', async () => {
  expect((await shell.ingest(await ballotBundle())).status).toBe('valid')
  const H = await ballotHash()
  const cast = await call<{ envelopeHash?: string; error?: string }>('ballotCastReading', H, 0, `letter:${letter}`)
  expect(cast.error).toBeUndefined()
  const f = await call<Record<string, any>>('ballot', H)
  expect(f.counts).toEqual([1, 0])
  expect(f.myVote).toMatchObject({ envelopeHash: cast.envelopeHash })
})
