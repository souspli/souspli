import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── People, as a grid ────────────────────────────────────────────────────────
// One row per key, each the same shape, sortable by any column and searchable.
// What it must keep straight is the three kinds of name: yours for the key,
// the key's for itself, and the key.

let shell: ShellHandle

test.beforeEach(async () => {
  test.setTimeout(90_000)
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
  const size = /^(\d+)x(\d+)$/.exec(process.env.ORGANIZER_SIZE ?? '')
  if (size) {
    await shell.app.evaluate((electron, [w, h]) => electron.BaseWindow.getAllWindows()[0]?.setSize(w, h), [Number(size[1]), Number(size[2])])
  }
  await new Promise((r) => setTimeout(r, 600))
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${name}.png`), Buffer.from(png, 'base64'))
}

const page = new TextEncoder().encode('<!doctype html><p>a letter</p>')
let n = 0

/** Someone with `letters` letters, the first a nametag when they name themselves. */
async function someone(letters: number, selfName?: string): Promise<string> {
  const priv = secp256k1.utils.randomSecretKey()
  const signer = ethSigner(priv)
  for (let i = 0; i < letters; i++) {
    const named = i === 0 && selfName !== undefined
    const outcome = await shell.ingest(
      await buildBundle(signer, {
        type: named ? 'nametag' : 'article',
        program: page,
        args: new Map([[named ? 'name' : 'title', named ? selfName : `letter ${i}`]]),
        created: 1_700_000_000 + n++
      })
    )
    expect(outcome.status).toBe('valid')
  }
  return Buffer.from(signer.pubkey).toString('hex')
}

const openPeople = async (): Promise<void> => {
  await chromeEval(`document.querySelector('[data-testid=tabs] [data-tab=people]').click()`)
  await expect.poll(() => chromeEval<boolean>(`document.querySelector('[data-testid=people-page]').hidden === false && !!document.querySelector('[data-testid=people-page]').getAttribute('data-loaded')`), { timeout: 15_000 }).toBe(true)
}
const order = (): Promise<string[]> => chromeEval<string[]>(`[...document.querySelectorAll('[data-testid=people-row]')].map((r) => r.getAttribute('data-author-key'))`)
const sortBy = (key: string): Promise<unknown> => chromeEval(`document.querySelector('[data-testid=people-sort-${key}]').click()`)
const type = (text: string): Promise<unknown> =>
  chromeEval(`(() => { const i = document.querySelector('[data-testid=people-search]'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')) })()`)
const cell = (key: string, cls: string): Promise<string> =>
  chromeEval<string>(`document.querySelector('[data-testid=people-row][data-author-key="${key}"] .${cls}')?.textContent ?? ''`)

test('one row per key, the same shape for all, sorted and searched', async () => {
  const crier = await someone(5, 'Town Crier Wire')
  const dora = await someone(3, 'Dorami')
  const anon = await someone(2)
  const zed = await someone(1, 'Zed')
  await shell.setPetname('eth-eip191', crier, 'The Town Crier')
  await shell.setPetname('eth-eip191', dora, 'dorami')
  await openPeople()

  // Most letters first, to begin with.
  expect(await order()).toEqual([crier, dora, anon, zed])
  expect(await chromeEval<string>(`document.querySelector('[data-testid=people-count]').textContent`)).toBe('4 keys')

  // The three names, each in its own column, for a key with all three...
  expect(await cell(crier, 'ppl-c-name')).toBe('The Town Crier')
  expect(await cell(crier, 'ppl-c-self')).toBe('“Town Crier Wire”')
  expect((await cell(crier, 'ppl-c-addr')).toLowerCase()).toBe(`0x${crier.slice(0, 6)}…${crier.slice(-4)}`)
  expect(await cell(crier, 'ppl-c-letters')).toBe('5 letters')
  // ...and for one with none but the address: the same columns, said plainly.
  expect(await cell(anon, 'ppl-c-name')).toBe('not named')
  expect(await cell(anon, 'ppl-c-self')).toBe('')
  expect(await cell(anon, 'ppl-c-letters')).toBe('2 letters')
  // Every count sits in one column, and every row is one height.
  const boxes = await chromeEval<{ right: number; height: number }[]>(
    `[...document.querySelectorAll('[data-testid=people-row]')].map((r) => ({ right: Math.round(r.querySelector('[data-testid=people-letters]').getBoundingClientRect().right), height: Math.round(r.getBoundingClientRect().height) }))`
  )
  expect(new Set(boxes.map((b) => b.right)).size, 'the letter counts line up').toBe(1)
  await shot('people-grid')

  // Sorting: a second press reverses; unnamed keys stay last either way.
  await sortBy('name')
  expect(await order()).toEqual([dora, crier, anon, zed])
  await sortBy('name')
  expect(await order()).toEqual([crier, dora, anon, zed])
  await sortBy('self')
  expect(await order()).toEqual([dora, crier, zed, anon])
  await sortBy('letters')
  expect(await order()).toEqual([crier, dora, anon, zed])
  await sortBy('letters')
  expect((await order())[0], 'fewest first').toBe(zed)
  expect(await chromeEval<string>(`document.querySelector('[data-testid=people-sort-letters]').getAttribute('aria-sort')`)).toBe('ascending')

  // Search: your name, theirs, or the address.
  await type('town')
  await expect.poll(order, { timeout: 5_000 }).toEqual([crier])
  await type('zed')
  await expect.poll(order, { timeout: 5_000 }).toEqual([zed])
  await type(`0x${anon.slice(0, 8)}`)
  await expect.poll(order, { timeout: 5_000 }).toEqual([anon])
  expect(await chromeEval<string>(`document.querySelector('[data-testid=people-count]').textContent`)).toBe('1 of 4')
  await type('')
  await expect.poll(async () => (await order()).length, { timeout: 5_000 }).toBe(4)

  // Unnamed: the keys still waiting for a name.
  expect(await chromeEval<string>(`document.querySelector('[data-testid=people-view-unnamed]').getAttribute('data-count')`)).toBe('2')
  await chromeEval(`document.querySelector('[data-testid=people-view-unnamed]').click()`)
  expect([...(await order())].sort()).toEqual([anon, zed].sort())
})

test('naming a key from its row updates the row, and the letters link opens the feed on that key', async () => {
  const anon = await someone(3)
  await someone(1, 'Other')
  await openPeople()
  const row = `[data-testid=people-row][data-author-key="${anon}"]`
  expect(await chromeEval<string>(`document.querySelector('${row} [data-testid=people-name]').textContent`)).toBe('Name…')

  await chromeEval(`document.querySelector('${row} [data-testid=people-name]').click()`)
  await expect.poll(() => chromeEval<boolean>(`!!document.querySelector('[data-testid=petname-modal]')`), { timeout: 10_000 }).toBe(true)
  await shell.setPetname('eth-eip191', anon, 'The quiet one')
  await chromeEval(`document.querySelector('.evm-modal-overlay')?.remove()`)
  await expect.poll(() => cell(anon, 'ppl-c-name'), { timeout: 10_000 }).toBe('The quiet one')
  expect(await chromeEval<string>(`document.querySelector('${row} [data-testid=people-name]').textContent`)).toBe('Rename…')
  expect(await chromeEval<string>(`document.querySelector('[data-testid=tabs]').getAttribute('data-current')`), 'still on People').toBe('people')

  // The right-click menu offers the same things as the row.
  const menu = await shell.app.evaluate(async (electron, key) => {
    const s = (electron.app as unknown as { __shell: { personMenu: (s: string, k: string) => { id: string }[] | null } }).__shell
    return s.personMenu('eth-eip191', key)!.map((i) => i.id)
  }, anon)
  expect(menu).toEqual(['letters', 'copy-address', 'name', 'vouch'])

  await chromeEval(`document.querySelector('${row} [data-testid=people-letters]').click()`)
  await expect.poll(() => chromeEval<string>(`document.querySelector('[data-testid=tabs]').getAttribute('data-current')`), { timeout: 10_000 }).toBe('letters')
  expect(await chromeEval<string>(`document.querySelector('[data-testid=feed-who]').value`)).toBe(`0x${anon}`)
  await expect.poll(() => chromeEval<number>(`document.querySelectorAll('.sh-feed-list .sh-feed-item').length`), { timeout: 10_000 }).toBe(3)
})

test('a library of many keys is one screen of rows, not a scroll of cards', async () => {
  test.setTimeout(180_000)
  const names = ['Ada', 'Grace', 'Linus', 'Margaret', 'Dennis', 'Barbara', 'Ken', 'Radia', 'Edsger', 'Frances']
  for (let i = 0; i < 24; i++) {
    const key = await someone(1 + ((i * 7) % 9), i % 3 === 0 ? undefined : names[i % names.length])
    if (i % 4 === 1) await shell.setPetname('eth-eip191', key, `${names[i % names.length]} from work`)
  }
  await openPeople()
  expect((await order()).length).toBe(24)
  const heights = await chromeEval<number[]>(`[...document.querySelectorAll('[data-testid=people-row]')].map((r) => Math.round(r.getBoundingClientRect().height))`)
  expect(new Set(heights).size, 'every row the same height').toBe(1)
  await shot('people-many')
})
