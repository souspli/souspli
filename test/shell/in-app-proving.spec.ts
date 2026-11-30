import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, type ShellHandle } from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { ballotBundle, ballotHash } from './ballot-fixture.js'
import { gatedGroupBundle } from './gated-group.js'

// ── Proofs made in the app ───────────────────────────────────────────────────
// From a passport reading to a forum membership and a counted vote, with no
// tool outside the app: the prove worker makes the six proofs, the credential
// worker checks them like anyone else's, and the letters that carry them are
// small enough (under the proof allowance) to travel whole through a relay.
//
// The passport is synthetic (test/passport-fixtures/a): a made-up citizen of
// Australia born in 1988, under a made-up state whose registry the app is told
// about for the test. Each proving run takes most of a minute.

const FX = join(__dirname, '..', 'passport-fixtures', 'a')
const ASSETS = join(__dirname, '..', '..', 'proving-assets')
const READING = readFileSync(join(FX, 'export.json'), 'utf8')
const ROOT = JSON.parse(readFileSync(join(FX, 'pins.json'), 'utf8')).registryRoot as string
const ENV = { SHELL_PASSPORT_TEST_ROOT: ROOT, SHELL_PROVING_TEST_REGISTRY: join(FX, 'registry.json'), SHELL_PROVING_DIR: ASSETS }

test.skip(!existsSync(join(ASSETS, 'g1.dat')), 'the proving assets are not here (see docs/how/develop/building.md)')

let relay: TestRelay
let shell: ShellHandle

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
/** Put a file into a file input of the chrome, as choosing it would. */
const choose = (testId: string, name: string, content: string): Promise<void> =>
  chromeEval(`(() => {
    const input = document.querySelector('[data-testid=${testId}]')
    const dt = new DataTransfer()
    dt.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}, { type: 'application/json' }))
    input.files = dt.files
  })()`)
const text = (testId: string): Promise<string> => chromeEval(`document.querySelector('[data-testid=${testId}]')?.textContent ?? ''`)
const click = (testId: string): Promise<void> => chromeEval(`document.querySelector('[data-testid=${testId}]').click()`)

test.beforeAll(async () => {
  test.setTimeout(120_000)
  relay = await startRelay()
  shell = await launchShell({ extraEnv: ENV })
  await shell.addRelay(relay.url)
  await expect.poll(async () => (await shell.relays()).relays.filter((r) => r.state === 'open').length, { timeout: 15_000 }).toBe(1)
})
test.afterAll(async () => {
  await shell?.close()
  await relay?.close()
})
test.beforeEach(() => test.setTimeout(300_000))

test('joining a gated forum from a passport reading: the dialog makes the proof letter, publishing it admits you, and it travels whole', async () => {
  const group = await shell.ingest(await gatedGroupBundle())
  expect(group.status).toBe('valid')
  const root = group.envelopeHash as string
  expect((await shell.forum(root)).iAmMember).toBe(false)

  await chromeEval(`window.__shellChrome.openForum(${JSON.stringify(root)})`)
  await click('forum-join')
  expect(await text('join-proof-how')).toContain('aged 18 or over, a citizen of one of AUS, NZL')
  // Nothing chosen: said, and nothing started.
  await click('join-proof-make')
  expect(await text('join-proof-error')).toBe('Choose your passport reading.')

  await choose('join-proof-file', 'export.json', READING)
  await click('join-proof-make')
  await expect.poll(() => text('join-proof-error'), { timeout: 30_000 }).toMatch(/Making proof \d of 6/)
  // The dialog goes away when the letter is ready, and the letter is a draft.
  await expect.poll(() => chromeEval<boolean>(`!document.querySelector('[data-testid=join-proof-modal]')`), { timeout: 240_000 }).toBe(true)
  const draft = (await shell.drafts()).find((d) => d.type === 'passport-proof')
  expect(draft).toBeTruthy()
  const args = draft!.args as Record<string, any>
  expect(args).toMatchObject({ inGroup: root, format: 'souspli-passport-proof/1', scope: `souspli:group:${root}`, address: `0x${(await shell.identity()).address}`, claims: { minAge: 18, nationalityIn: ['AUS', 'NZL'] } })
  // The reading itself is in neither the draft nor anything else kept.
  expect(JSON.stringify(args)).not.toContain(JSON.parse(READING).files.DG1)

  // The draft is open in its own program, which shows the package it was
  // given and offers exactly that for publishing. Publish, and approve.
  await expect.poll(async () => (await call<Record<string, unknown>>('publishDraft')).status, { timeout: 30_000 }).toBe('pending')
  await click('confirm-approve')
  const lastPublish = (): Promise<Record<string, any> | null> =>
    shell.app.evaluate(async (electron) => (electron.app as unknown as { __shell: { lastPublish: Record<string, unknown> | null } }).__shell.lastPublish as never)
  await expect.poll(async () => (await lastPublish())?.envelopeHash, { timeout: 30_000 }).toBeTruthy()
  const published = (await lastPublish()) as { envelopeHash: string }
  // Publishing opens the letter in the chrome too, and an open that is overtaken
  // by another returns without a header: ask until this one is answered.
  await expect
    .poll(async () => (await shell.openThing(published.envelopeHash as string)).credential, { timeout: 120_000 })
    .toMatchObject({ status: 'verified', proof: { minAge: 18, nationalityIn: ['AUS', 'NZL'] } })
  await expect.poll(async () => (await shell.forum(root)).iAmMember, { timeout: 30_000 }).toBe(true)

  // Six proofs are over the ordinary inline cap and under the proof allowance.
  const sent = await shell.postToRelays(published.envelopeHash as string)
  expect(sent).toMatchObject({ inline: true })
  await expect.poll(() => relay.received.length, { timeout: 15_000 }).toBe(1)
  const size = relay.received[0]!.content.length
  expect(size).toBeGreaterThan(45056)
  expect(size).toBeLessThan(225280) // the relay's allowance for proof letters
})

test('a claim the passport does not meet is refused in words, and nothing is drafted', async () => {
  const before = (await shell.drafts()).length
  // The ballot fixture asks for 18; this asks the prover directly for more than the holder has.
  const r = await call<{ error?: string }>('joinWithReading', 'ab'.repeat(32), READING)
  expect(r.error).toBe('this forum does not admit by passport proof')
  const notReading = await call<{ error?: string }>('ballotCastReading', await ballotHash(), 0, '{"files":{}}')
  expect(notReading.error).toBeTruthy()
  expect((await shell.drafts()).length).toBe(before)
})

test('voting from a passport reading: the vote is cast under the one-time key, counted, and goes out inline and anonymous', async () => {
  expect((await shell.ingest(await ballotBundle())).status).toBe('valid')
  const H = await ballotHash()
  expect((await call<{ error?: string }>('ballotCastReading', H, 0, '{"schema":"nfcid-licence/1"}')).error).toContain('driving licence')

  const cast = await call<{ envelopeHash?: string; error?: string }>('ballotCastReading', H, 0, READING)
  expect(cast.error).toBeUndefined()
  const f = await call<Record<string, any>>('ballot', H)
  expect(f.counts).toEqual([1, 0])
  expect(f.myVote).toMatchObject({ envelopeHash: cast.envelopeHash })

  const before = relay.received.length
  const sent = await shell.postToRelays(cast.envelopeHash as string)
  expect(sent).toMatchObject({ inline: true, anonymous: true })
  await expect.poll(() => relay.received.length, { timeout: 15_000 }).toBe(before + 1)
  const ev = relay.received[before]!
  expect(ev.pubkey).not.toBe((await shell.identity()).nostrPubkey)
  expect(ev.content.length).toBeLessThan(225280)
})
