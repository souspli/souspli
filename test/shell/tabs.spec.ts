import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── The tab strip ────────────────────────────────────────────────────────────
// Where you are in the window is said by the chrome, in the top bar, where no
// letter can draw. The rule that makes it worth trusting: a letter is only
// ever on screen under the Letters tab. Every other tab hides the letter view
// before it shows its page, so a letter that paints a fake page is still
// sitting under a strip that says Letters.

let shell: ShellHandle

test.beforeEach(async () => {
  test.setTimeout(60_000)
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

async function shot(name: string): Promise<void> {
  const out = process.env.ORGANIZER_SHOTS
  if (!out) return
  await new Promise((r) => setTimeout(r, 500))
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${name}.png`), Buffer.from(png, 'base64'))
}

const current = (): Promise<string> => chromeEval<string>(`document.querySelector('[data-testid=tabs]').getAttribute('data-current')`)
const lit = (): Promise<string[]> =>
  chromeEval<string[]>(`[...document.querySelectorAll('[data-testid=tabs] [aria-selected=true]')].map((b) => b.getAttribute('data-tab'))`)
const press = (tab: string): Promise<unknown> => chromeEval(`document.querySelector('[data-testid=tabs] [data-tab=${tab}]').click()`)
const view = (): Promise<{ overlays: number; mounted: boolean; occluded: boolean }> =>
  shell.app.evaluate(async (electron) => {
    const s = (electron.app as unknown as { __shell: { viewState: () => unknown } }).__shell
    return s.viewState() as never
  })

async function letter(title: string): Promise<string> {
  const outcome = await shell.ingest(
    await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
      type: 'article',
      program: new TextEncoder().encode('<!doctype html><p>a letter</p>'),
      args: new Map([['title', title]])
    })
  )
  return outcome.envelopeHash as string
}

test('the strip names every section in fixed words, and starts on Letters', async () => {
  expect(await chromeEval<string[]>(`[...document.querySelectorAll('[data-testid=tabs] [role=tab]')].map((b) => b.textContent)`)).toEqual([
    'Letters',
    'Forum',
    'Organize',
    'People',
    'Relays',
    'Transfers',
    'Account',
    'API'
  ])
  expect(await current()).toBe('letters')
  expect(await lit()).toEqual(['letters'])
  // It is in the top bar, above the line the letter view starts at.
  const box = await chromeEval<{ tabsBottom: number; mainTop: number }>(
    `({ tabsBottom: document.querySelector('[data-testid=tabs]').getBoundingClientRect().bottom, mainTop: document.querySelector('.sh-main').getBoundingClientRect().top })`
  )
  expect(box.tabsBottom).toBeLessThanOrEqual(box.mainTop)
  // Open file sits with the paste box and Ingest: the three ways in.
  expect(
    await chromeEval<boolean>(`(() => { const row = document.querySelector('.sh-topbar-row'); return [...row.querySelectorAll('button')].map((b) => b.textContent).join('|') === 'Open file…|Ingest' })()`)
  ).toBe(true)
  await shot('tabs-letters')
})

test('a letter is on screen only under Letters: every page hides it first', async () => {
  const hash = await letter('the one being read')
  await chromeEval(`void window.__shellChrome.openThing(${JSON.stringify(hash)})`)
  await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: false })
  expect(await current()).toBe('letters')

  for (const tab of ['organize', 'forum', 'people']) {
    await press(tab)
    await expect.poll(current, { timeout: 15_000 }).toBe(tab)
    expect(await lit(), `only ${tab} is lit`).toEqual([tab])
    expect(await view(), `the letter is hidden under ${tab}`).toMatchObject({ mounted: true, occluded: true })
    expect(await chromeEval<boolean>(`document.querySelector('.sh-main').hidden && document.querySelector('.sh-feed').hidden`)).toBe(true)
    if (tab === 'organize') await shot('tabs-organize')
  }

  // Back to Letters: the page is gone and the letter is back.
  await press('letters')
  await expect.poll(current, { timeout: 15_000 }).toBe('letters')
  await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: false })
  expect(await chromeEval<boolean>(`document.querySelector('.sh-main').hidden`)).toBe(false)
})

test('opening a letter from a page, Escape, and the File menu all move the strip', async () => {
  const hash = await letter('opened from the organizer')
  await press('organize')
  await expect.poll(current, { timeout: 15_000 }).toBe('organize')

  // A page that opens a letter hands over to Letters.
  await chromeEval(`void window.__shellChrome.openThing(${JSON.stringify(hash)})`)
  await expect.poll(current, { timeout: 15_000 }).toBe('letters')
  await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: false })

  // A page that closes itself (Escape) says so on the strip.
  await press('organize')
  await expect.poll(current, { timeout: 15_000 }).toBe('organize')
  await chromeEval(`document.querySelector('[data-testid=organizer-page]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await expect.poll(current, { timeout: 15_000 }).toBe('letters')
  expect(await lit()).toEqual(['letters'])

  // File → Organize… is the same tab.
  await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    wc!.send('shell:open-organizer')
  })
  await expect.poll(current, { timeout: 15_000 }).toBe('organize')
})

test('Relays, Transfers and Account are pages too, built when chosen and gone when left', async () => {
  const hash = await letter('under the pages')
  await chromeEval(`void window.__shellChrome.openThing(${JSON.stringify(hash)})`)
  await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: false })
  for (const [tab, testid] of [
    ['relays', 'relays-modal'],
    ['transfers', 'transfers-modal'],
    ['account', 'account-modal'],
    ['api', 'api-page']
  ] as const) {
    await press(tab)
    await expect.poll(current, { timeout: 15_000 }).toBe(tab)
    expect(await chromeEval<boolean>(`!!document.querySelector('.sh-page [data-testid=${testid}]')`)).toBe(true)
    expect(await chromeEval<number>(`document.querySelectorAll('.sh-page').length`), 'one page at a time').toBe(1)
    expect(await chromeEval<number>(`document.querySelectorAll('.evm-modal-overlay').length`), 'not a dialog').toBe(0)
    expect(await lit()).toEqual([tab])
    await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: true })
    await shot(`tabs-${tab}`)
  }
  await chromeEval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await expect.poll(current, { timeout: 15_000 }).toBe('letters')
  expect(await chromeEval<number>(`document.querySelectorAll('.sh-page').length`)).toBe(0)
  await expect.poll(view, { timeout: 15_000 }).toMatchObject({ mounted: true, occluded: false })
  // The key at the right of the strip is a way to Account.
  await chromeEval(`document.querySelector('[data-testid=account-open]').click()`)
  await expect.poll(current, { timeout: 15_000 }).toBe('account')
})
