import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, jsToCbor, type ShellHandle } from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { hash, parseBundle, toHex } from '../../src/format/index.js'

// ── Several forums on the Forum page ─────────────────────────────────────────
// The Forum page shows one forum. "forums" in its bar lists the ones joined and
// opens an invitation to another: the same thing the phone has under You.

let relay: TestRelay
let shell: ShellHandle
let gardeners: string
let gardenersLetter: Uint8Array

test.beforeAll(async () => {
  relay = await startRelay()
  const group = (name: string): Promise<Uint8Array> =>
    buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), { type: 'group', args: jsToCbor({ name, purpose: `About ${name}.`, notes: '', members: [] }) })
  const coffee = await group('Coffee Talk')
  const other = await group('Gardeners')
  gardeners = toHex(hash(parseBundle(other).envelope))
  gardenersLetter = other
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
const joinedRows = (): Promise<string[]> => ev<string[]>(`[...document.querySelectorAll('[data-testid=my-forum][data-joined]')].map((r) => r.querySelector('.sh-forum-name').textContent)`)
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
  // Every forum this library knows is listed: the one joined, and the one only held.
  expect(await rows()).toEqual(['Coffee Talk · showing', 'Gardeners'])
  expect(await joinedRows()).toEqual(['Coffee Talk · showing'])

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
  // Left, not gone: it is off the Forum page and still a forum this library holds.
  await expect.poll(joinedRows, { timeout: 10_000 }).toEqual(['Coffee Talk · showing'])
  expect(await rows()).toEqual(['Coffee Talk · showing', 'Gardeners'])

  // Back onto the Forum page from the list. The name signed there before stands: nothing is asked.
  await click('my-forum-enter')
  await expect.poll(brand, { timeout: 10_000 }).toBe('Gardeners')
  expect(await has('ask-line')).toBe(false)
  expect(await ev<string>(`document.querySelector('.hn-me').textContent`)).toBe('Annie')

  // With two on the page, its header switches between them.
  expect(await ev<string[]>(`[...document.querySelector('[data-testid=forum-switch]').options].map((o) => o.textContent)`)).toEqual(['Coffee Talk', 'Gardeners'])
  await ev(`(() => { const s = document.querySelector('[data-testid=forum-switch]'); s.value = s.options[0].value; s.dispatchEvent(new Event('change')) })()`)
  await expect.poll(brand, { timeout: 10_000 }).toBe('Coffee Talk')

  // Retire: gone from the page, from the list, and from the library, with what was posted into it.
  const before = await ev<number>(`window.shell.feed({}).then((r) => r.length)`)
  await openForums()
  await ev(`document.querySelector('[data-testid=my-forum][data-root="${gardeners}"] [data-testid=my-forum-retire]').click()`)
  await expect.poll(() => has('danger-confirm'), { timeout: 5_000 }).toBe(true)
  await click('danger-confirm')
  await expect.poll(rows, { timeout: 20_000 }).toEqual(['Coffee Talk · showing'])
  expect(await has('forum-switch')).toBe(false)
  expect(await ev<number>(`window.shell.forums().then((f) => f.filter((x) => x.root === ${JSON.stringify(gardeners)}).length)`)).toBe(0)
  // Its own letter and the name signed into it, at least.
  expect(await ev<number>(`window.shell.feed({}).then((r) => r.length)`)).toBeLessThanOrEqual(before - 2)
  // The relay still has it, and it does not come back.
  await new Promise((r) => setTimeout(r, 3000))
  expect(await rows()).toEqual(['Coffee Talk · showing'])

  // Not from a file either, while it is retired.
  expect(await shell.ingest(gardenersLetter)).toMatchObject({ status: 'invalid', reason: expect.stringContaining('a forum you retired') })
  expect(await rows()).toEqual(['Coffee Talk · showing'])

  // Unless it is asked for: following an invitation to it is a change of mind.
  // (This relay never had the forum's own letter, so the invitation finds nothing; the retirement is over all the same.)
  await type('invitation-text', `https://souspli.org/f#${gardeners}`)
  await click('invitation-open')
  await expect.poll(() => has('invitation-back'), { timeout: 20_000 }).toBe(true)
  expect(await shell.ingest(gardenersLetter)).toMatchObject({ status: 'valid' })
  await click('invitation-back')
  await expect.poll(rows, { timeout: 10_000 }).toEqual(['Coffee Talk · showing', 'Gardeners'])
})
