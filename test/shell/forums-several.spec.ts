import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, jsToCbor, type ShellHandle } from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { hash, parseBundle, toHex } from '../../src/format/index.js'

// ── Several forums on the Forum page ─────────────────────────────────────────
// The Forum page shows one forum. "forums" in its bar lists the ones joined and
// opens an invitation to another: the same thing the phone has under You.

let relay: TestRelay
let shell: ShellHandle
let gardeners: string

test.beforeAll(async () => {
  relay = await startRelay()
  const group = (name: string): Promise<Uint8Array> =>
    buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), { type: 'group', args: jsToCbor({ name, purpose: `About ${name}.`, notes: '', members: [] }) })
  const coffee = await group('Coffee Talk')
  const other = await group('Gardeners')
  gardeners = toHex(hash(parseBundle(other).envelope))
  shell = await launchShell({ extraEnv: { SHELL_SUGGESTED_RELAY: relay.url, SHELL_WELCOME_FORUM_B64: Buffer.from(coffee).toString('base64') } })
  // The second forum's letter is here already, as if the relay had brought it.
  await shell.ingest(other)
})
test.afterAll(async () => {
  await shell?.close()
  await relay?.close()
})

function ev<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}
const has = (testid: string): Promise<boolean> => ev<boolean>(`!!document.querySelector('[data-testid=${testid}]')`)
const click = (testid: string): Promise<void> => ev(`document.querySelector('[data-testid=${testid}]').click()`)
const type = (testid: string, text: string): Promise<void> => ev(`document.querySelector('[data-testid=${testid}]').value = ${JSON.stringify(text)}`)
const rows = (): Promise<string[]> => ev<string[]>(`[...document.querySelectorAll('[data-testid=my-forum]')].map((r) => r.querySelector('.sh-forum-name').textContent)`)
const brand = (): Promise<string> => ev<string>(`document.querySelector('.hn-brand').textContent`)
const openForums = async (): Promise<void> => {
  await click('forum-nav-forums')
  await expect.poll(() => has('my-forums-modal'), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => has('invitation-text'), { timeout: 10_000 }).toBe(true)
}

test('an invitation is followed from the Forum page, and the forums are switched between and left', async () => {
  expect((await ev<{ error?: string }>(`window.shell.forumJoin('Ann')`)).error).toBeUndefined()
  await ev(`window.__shellChrome.openForumPage()`)
  await expect.poll(brand, { timeout: 10_000 }).toBe('Coffee Talk')

  await openForums()
  expect(await rows()).toEqual(['Coffee Talk · showing'])

  // Something that is not an invitation goes nowhere.
  await type('invitation-text', 'https://example.org/nope')
  await click('invitation-open')
  expect(await has('invitation-forum')).toBe(false)

  await type('invitation-text', `https://souspli.org/f#${gardeners}`)
  await click('invitation-open')
  await expect.poll(() => has('invitation-name'), { timeout: 15_000 }).toBe(true)
  const preview = await ev<string>(`document.querySelector('[data-testid=my-forums-modal]').innerText`)
  expect(preview).toContain('Gardeners')
  expect(preview).toContain('About Gardeners.')
  expect(preview).toMatch(/run by whoever keeps it/)
  await type('invitation-name', 'Annie')
  await click('invitation-join')
  await expect.poll(brand, { timeout: 15_000 }).toBe('Gardeners')
  expect(await has('my-forums-modal')).toBe(false)
  expect(await ev<string>(`document.querySelector('.hn-me').textContent`)).toBe('Annie')

  await openForums()
  expect(await rows()).toEqual(['Coffee Talk', 'Gardeners · showing'])
  await ev(`[...document.querySelectorAll('[data-testid=my-forum]')][1].querySelector('[data-testid=my-forum-invite]').click()`)
  await expect.poll(() => shell.app.evaluate((electron) => electron.clipboard.readText()), { timeout: 5_000 }).toBe(`https://souspli.org/f#${gardeners}`)

  await click('my-forum-show')
  await expect.poll(brand, { timeout: 10_000 }).toBe('Coffee Talk')
  expect(await ev<string>(`document.querySelector('.hn-me').textContent`)).toBe('Ann')

  await openForums()
  await ev(`[...document.querySelectorAll('[data-testid=my-forum]')][1].querySelector('[data-testid=my-forum-leave]').click()`)
  await expect.poll(() => has('danger-confirm'), { timeout: 5_000 }).toBe(true)
  await click('danger-confirm')
  await expect.poll(rows, { timeout: 10_000 }).toEqual(['Coffee Talk · showing'])
})
