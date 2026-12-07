import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── The feed says how many letters there are, and reaches all of them ────────
// It used to read "FEED · 200" for any library past two hundred letters: the
// query stopped at a page and the heading counted the page. The heading now
// counts what the query matches, and the list fetches the rest as it is
// scrolled.

let shell: ShellHandle

test.beforeEach(async () => {
  shell = await launchShell()
})
test.afterEach(async () => {
  await shell?.close()
})

async function chromeEval<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

const drawn = (): Promise<number> => chromeEval<number>(`document.querySelectorAll('.sh-feed-list .sh-feed-item').length`)
const head = (): Promise<string> => chromeEval<string>(`document.querySelector('[data-testid=feed-head-label]').textContent`)
const moreLeft = (): Promise<string | null> =>
  chromeEval<string | null>(`document.querySelector('[data-testid=feed-more]')?.getAttribute('data-left') ?? null`)

test('the heading counts every letter, and scrolling reaches the oldest', async () => {
  // Admitting hundreds of letters one at a time is slow on a loaded runner.
  test.setTimeout(240_000)
  const signer = ethSigner(secp256k1.utils.randomSecretKey())
  const page = new TextEncoder().encode('<!doctype html><p>a letter</p>')
  const before = (await shell.feed({ rollUp: true, limit: 1000 })).length
  let oldest = ''
  for (let i = 0; i < 405; i++) {
    const outcome = await shell.ingest(await buildBundle(signer, { type: 'article', program: page, args: new Map([['title', `letter ${i}`]]), created: 1_700_000_000 + i }))
    if (i === 0) oldest = outcome.envelopeHash as string
  }
  const total = before + 405

  await expect.poll(head, { timeout: 20_000 }).toBe(`Feed · ${total}`)
  expect(await drawn(), 'one page is drawn').toBe(200)
  expect(await moreLeft()).toBe(String(total - 200))

  // Scrolling to the end fetches the next page, and the one after.
  const toEnd = `(() => { const p = document.querySelector('.sh-feed'); p.scrollTop = p.scrollHeight; p.dispatchEvent(new Event('scroll')) })()`
  await chromeEval(toEnd)
  await expect.poll(drawn, { timeout: 15_000 }).toBe(400)
  expect(await head(), 'the heading does not change as more is drawn').toBe(`Feed · ${total}`)
  await chromeEval(toEnd)
  await expect.poll(drawn, { timeout: 15_000 }).toBe(total)
  expect(await moreLeft(), 'nothing is left').toBeNull()
  expect(await chromeEval<boolean>(`!!document.querySelector('.sh-feed-list [data-thing="${oldest}"]')`), 'the first letter admitted').toBe(true)
  expect(
    await chromeEval<number>(`new Set([...document.querySelectorAll('.sh-feed-list .sh-feed-item')].map((e) => e.getAttribute('data-thing'))).size`),
    'no letter is drawn twice'
  ).toBe(total)

  // A refresh (a letter arriving) keeps what was showing and counts the newcomer.
  await shell.ingest(await buildBundle(signer, { type: 'article', program: page, args: new Map([['title', 'one more']]), created: 1_800_000_000 }))
  await expect.poll(head, { timeout: 15_000 }).toBe(`Feed · ${total + 1}`)
  await expect.poll(drawn, { timeout: 15_000 }).toBe(total + 1)

  // A narrower question starts again from its own first page and its own count.
  await chromeEval(`document.querySelector('[data-testid=feed-filter-mine]').click()`)
  await expect.poll(head, { timeout: 15_000 }).toMatch(/^By you · \d+$/)
  expect(await moreLeft()).toBeNull()
})
