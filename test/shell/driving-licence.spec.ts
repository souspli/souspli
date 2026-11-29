import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, ethAddress, secp256k1, type ShellHandle } from './helpers.js'
import { bindChallenge } from '../../src/shell/credential/passport.js'
import { makeState, type TestLicence } from '../passport-fixture.js'

// ── Driving licence letters ──────────────────────────────────────────────────
// A `driving-licence` letter carries a licence chip reading. As with a passport
// letter, what it is worth is decided by the shell, against the author key, and
// shown in the header -- never by the letter's program. The licences here come
// from a made-up issuer the app is told to trust through
// SHELL_PASSPORT_TEST_ANCHOR.

const program = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'driving-licence.html')))
const passportProgram = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'passport.html')))
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const state = makeState('UTO', true)

let shell: ShellHandle
let licence: TestLicence
let holder: Uint8Array

type Credential = { kind: string; status: string; reason?: string; licence?: Record<string, unknown> }

/** A licence letter by `priv`; `bind` is the key the chip is asked to sign (default: the author). */
async function letter(priv: Uint8Array, l: TestLicence, opts: { bind?: Uint8Array | null; dg1?: Uint8Array; type?: string } = {}): Promise<Uint8Array> {
  const bindTo = opts.bind === undefined ? ethAddress(priv) : opts.bind
  const args: Record<string, string> = { dg1: b64(opts.dg1 ?? l.dg1), sod: b64(l.sod) }
  if (bindTo) {
    args.dg13 = b64(l.dg13)
    args.aaResponse = b64(l.chipSign(bindChallenge(bindTo)))
  }
  return buildBundle(ethSigner(priv), { type: opts.type ?? 'driving-licence', program: opts.type === 'passport' ? passportProgram : program, args: new Map(Object.entries(args)) })
}

async function open(bundle: Uint8Array): Promise<Credential | null> {
  const r = await shell.ingest(bundle)
  expect(r.status).toBe('valid')
  const header = await shell.openThing(r.envelopeHash as string)
  return (header.credential ?? null) as Credential | null
}

async function chromeEval<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

type ModeState = { viewWcId: number | null; editWcId: number | null } | null

/** Run `js` in the open letter's own page (its view or its edit cage). */
async function letterEval<T>(js: string, which: 'view' | 'edit'): Promise<T> {
  return shell.app.evaluate(
    async (electron, a) => {
      const s = (electron.app as unknown as { __shell: { modeState: () => ModeState } }).__shell.modeState()
      const id = a.which === 'edit' ? s?.editWcId : s?.viewWcId
      if (id == null) throw new Error(`no ${a.which} cage`)
      return (await electron.webContents.fromId(id)!.executeJavaScript(a.js)) as never
    },
    { which, js }
  )
}

test.beforeAll(async () => {
  shell = await launchShell({ extraEnv: { SHELL_PASSPORT_TEST_ANCHOR: b64(state.anchor) } })
  licence = state.issueLicence()
  holder = secp256k1.utils.randomSecretKey()
})

test.afterAll(async () => {
  await shell?.close()
})

test('a genuine licence whose chip signed the author key: verified, and tied to the key', async () => {
  const c = await open(await letter(holder, licence))
  expect(c).toMatchObject({ kind: 'driving-licence', status: 'verified' })
  expect(c?.licence).toMatchObject({ surname: 'ERIKSSON', givenNames: 'ANNA MARIA', issuingState: 'UTO', categories: ['AM', 'B'], chip: 'signed', expired: false })
  // A licence states no nationality, and the verdict does not invent one.
  expect(Object.keys(c?.licence ?? {})).not.toContain('nationality')
})

test('the same licence without a chip signature: genuine data, not tied to the key', async () => {
  const c = await open(await letter(secp256k1.utils.randomSecretKey(), licence, { bind: null }))
  expect(c?.status).toBe('verified')
  expect(c?.licence).toMatchObject({ chip: 'absent' })
})

test('a letter copied under another key fails: the chip signed the holder, not the copier', async () => {
  const c = await open(await letter(secp256k1.utils.randomSecretKey(), licence, { bind: ethAddress(holder) }))
  expect(c).toMatchObject({ kind: 'driving-licence', status: 'invalid' })
})

test('altered licence data fails', async () => {
  const dg1 = Uint8Array.from(licence.dg1)
  dg1[30]! ^= 1
  expect((await open(await letter(holder, licence, { dg1 })))?.status).toBe('invalid')
})

test('licence data in a passport letter is not a passport', async () => {
  const c = await open(await letter(holder, licence, { type: 'passport', bind: null }))
  expect(c).toMatchObject({ kind: 'passport', status: 'invalid' })
})

test('the header draws the verdict, in pixels the letter cannot reach', async () => {
  const r = await shell.ingest(await letter(holder, licence))
  await chromeEval(`window.__shellChrome.openThing(${JSON.stringify(r.envelopeHash)})`)
  const badge = (testid: string, attr: string): Promise<{ text: string | null; attr: string | null } | null> =>
    chromeEval(
      `(() => { const b = document.querySelector('[data-testid=${testid}]'); return b ? { text: b.textContent, attr: b.getAttribute('${attr}') } : null })()`
    )
  await expect.poll(() => badge('header-credential', 'data-credential'), { timeout: 10_000 }).toMatchObject({ attr: 'verified' })
  expect((await badge('header-credential', 'data-credential'))?.text).toBe('✓ driving licence: ERIKSSON, ANNA MARIA · UTO')
  expect(await badge('header-credential-chip', 'data-chip')).toMatchObject({ attr: 'signed', text: '✓ chip signed this key' })
})

test('the licence type shows the data and makes no claim of its own', async () => {
  const r = await shell.ingest(await letter(holder, licence))
  await shell.openThing(r.envelopeHash as string)
  const text = (): Promise<string> => letterEval(`document.querySelector('.page').textContent`, 'view')
  await expect.poll(text, { timeout: 10_000 }).toContain('ERIKSSON')
  const page = await text()
  expect(page).toContain('ANNA MARIA')
  expect(page).toContain('1974-08-12')
  expect(page).toContain('AM, B')
  expect(page).toContain('checked by Souspli and stated in the header')
  // "Reserve ✓ for nothing": verification marks belong to the header.
  expect(page).not.toMatch(/[✓✔]|verified/i)
})

test('writing one: the type reads the reader app’s licence file, keeps only what a verifier needs, and refuses a passport', async () => {
  const draft = await shell.newDraft('starter:driving-licence')
  await shell.openThing(draft.id as string)
  const address = Buffer.from(ethAddress(holder)).toString('hex').toUpperCase()
  const file = (boundTo: string | null): string =>
    JSON.stringify({
      schema: 'nfcid-licence/1',
      // DG14 is in the reader's file and has no business in the letter.
      files: { DG1: b64(licence.dg1), 'EF.SOD': b64(licence.sod), DG13: b64(licence.dg13), DG14: b64(new Uint8Array(40).fill(7)) },
      chipAuth: {
        method: 'Active Authentication',
        status: 'Passed',
        aaChallengeHex: '0011223344556677',
        aaResponseHex: Buffer.from(licence.chipSign(bindChallenge(ethAddress(holder)))).toString('hex').toUpperCase(),
        ...(boundTo ? { aaBoundAddressHex: boundTo } : {})
      }
    })
  const pick = (json: string): Promise<void> =>
    letterEval(
      `(() => { const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(json)}], 'licence.json', { type: 'application/json' }));
        const input = document.getElementById('edit-file'); input.files = dt.files; input.dispatchEvent(new Event('change')) })()`,
      'edit'
    )
  const page = (): Promise<string> => letterEval(`document.querySelector('.page').textContent`, 'edit')
  await expect.poll(() => letterEval<boolean>(`!!document.getElementById('edit-file')`, 'edit'), { timeout: 15_000 }).toBe(true)

  await pick(file(address))
  await expect.poll(page, { timeout: 10_000 }).toContain('ERIKSSON')
  expect(await page()).toContain(`The chip signed the Souspli address 0x${address.toLowerCase()}`)

  await pick(file(null))
  await expect.poll(page, { timeout: 10_000 }).toContain('no chip signature for a Souspli address')

  const passport = state.issue()
  await pick(JSON.stringify({ files: { DG1: b64(passport.dg1), 'EF.SOD': b64(passport.sod) } }))
  await expect.poll(page, { timeout: 10_000 }).toContain('not a driving licence reading')
})
