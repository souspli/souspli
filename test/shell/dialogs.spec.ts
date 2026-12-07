import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'
import { gatedGroupBundle } from './gated-group.js'
import { startRelay, type TestRelay } from './relay-server.js'

// ── Dialogs ──────────────────────────────────────────────────────────────────
// What a person is told when they act through a dialog, and that they can
// always get out of one:
//
//  - Escape closes every dialog under File. (Relays and Transfers once tidied
//    up on Escape and stayed open.)
//  - Share says what EACH relay answered. Handing a letter to a connected
//    relay is not the relay taking it: one that refuses, or cannot even read
//    what it was sent, used to be reported as "Posted".
//  - Relays lists what you have posted on each relay, and can take a post
//    down there.
//
// Set DIALOG_SHOTS to a directory to also save a picture of each dialog, and
// DIALOG_SHOT_SIZE to "1920x1080" (in CSS pixels) to size the window first.

const NAMETAG = readFileSync(join(__dirname, '..', '..', 'samples', 'nametag.html'))
const SHOTS = process.env.DIALOG_SHOTS
const SHOT_SIZE = /^(\d+)x(\d+)$/.exec(process.env.DIALOG_SHOT_SIZE ?? '')

test.beforeEach(() => test.setTimeout(90_000))

async function chromeEval<T>(shell: ShellHandle, js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

/** Send the chrome what the File menu sends it. */
const menu = (shell: ShellHandle, channel: string): Promise<void> =>
  shell.app.evaluate((electron, ch) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    wc!.send(ch)
  }, channel)

/** A real key press, delivered the way the keyboard delivers one. */
const pressEscape = (shell: ShellHandle): Promise<void> =>
  shell.app.evaluate((electron) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    wc!.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc!.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  })

const open = (shell: ShellHandle): Promise<number> => chromeEval<number>(shell, `document.querySelectorAll('.evm-modal-overlay').length`)
const text = (shell: ShellHandle, sel: string): Promise<string> =>
  chromeEval<string>(shell, `document.querySelector(${JSON.stringify(sel)})?.textContent ?? ''`)
const click = (shell: ShellHandle, sel: string): Promise<void> => chromeEval(shell, `document.querySelector(${JSON.stringify(sel)}).click()`)

async function shot(shell: ShellHandle, name: string, scrollTo?: string): Promise<void> {
  if (!SHOTS) return
  if (scrollTo) await chromeEval(shell, `document.querySelector(${JSON.stringify(scrollTo)}).scrollIntoView({ block: 'start' })`)
  mkdirSync(SHOTS, { recursive: true })
  if (SHOT_SIZE) {
    await shell.app.evaluate((electron, [w, h]) => electron.BaseWindow.getAllWindows()[0]!.setSize(w!, h!), [Number(SHOT_SIZE[1]), Number(SHOT_SIZE[2])])
  }
  // Let the frame that holds what was just checked reach the screen.
  await chromeEval(shell, `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 400))))`)
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(png, 'base64'))
}

async function connected(shell: ShellHandle, n: number): Promise<void> {
  await expect.poll(async () => (await shell.relays()).relays.filter((r) => r.state === 'open').length, { timeout: 15_000 }).toBe(n)
}

async function person(shell: ShellHandle, name: string): Promise<{ priv: Uint8Array; key: string }> {
  const priv = secp256k1.utils.randomSecretKey()
  const bundle = await buildBundle(ethSigner(priv), { type: 'nametag', program: new Uint8Array(NAMETAG), args: new Map([['name', name]]) })
  const outcome = await shell.ingest(bundle)
  expect(outcome.status).toBe('valid')
  return { priv, key: (outcome.author as { k: string }).k }
}

test('Escape leaves everything under File: the pages and the one dialog', async () => {
  const shell = await launchShell()
  try {
    const tab = (): Promise<string> => chromeEval<string>(shell, `window.__shellChrome.currentTab()`)
    // Account, Transfers and Relays are pages on the tab strip.
    for (const [channel, testid, id] of [
      ['shell:open-account', 'account-modal', 'account'],
      ['shell:open-sharing', 'transfers-modal', 'transfers'],
      ['shell:open-relays', 'relays-modal', 'relays']
    ] as const) {
      await menu(shell, channel)
      await expect.poll(tab, { message: `${channel} selects its tab`, timeout: 10_000 }).toBe(id)
      expect(await chromeEval<boolean>(shell, `!!document.querySelector('.sh-page [data-testid=${testid}]')`), channel).toBe(true)
      expect(await open(shell), `${channel} is not a dialog`).toBe(0)
      await shot(shell, channel.replace('shell:open-', 'file-'))
      await pressEscape(shell)
      await expect.poll(tab, { message: `Escape leaves ${channel}`, timeout: 5_000 }).toBe('letters')
      expect(await chromeEval<boolean>(shell, `!!document.querySelector('.sh-page')`)).toBe(false)
    }
    // Forums… is still a dialog.
    await menu(shell, 'shell:open-forums')
    await expect.poll(() => open(shell), { timeout: 10_000 }).toBe(1)
    expect(await chromeEval<boolean>(shell, `!!document.querySelector('[data-testid=forums-modal]')`)).toBe(true)
    await shot(shell, 'file-forums')
    await pressEscape(shell)
    await expect.poll(() => open(shell), { message: 'Escape closes Forums', timeout: 5_000 }).toBe(0)
  } finally {
    await shell.close()
  }
})

test('Share says what each relay answered, not that the letter was sent', async () => {
  const takes = await startRelay()
  const refuses = await startRelay()
  const shell = await launchShell()
  try {
    await shell.addRelay(takes.url)
    await shell.addRelay(refuses.url)
    await connected(shell, 2)
    const { outcome } = await shell.compose(NAMETAG.toString('base64'), 'nametag')
    const hash = outcome.envelopeHash as string
    const row = (relay: TestRelay): string => `[data-testid=share-relay-reply][data-relay-url="${relay.url}"]`
    const post = async (): Promise<void> => {
      await chromeEval(shell, `window.__shellChrome.openShare(${JSON.stringify(hash)}, 'nametag')`)
      await expect.poll(() => text(shell, '[data-testid=share-relay-note]'), { timeout: 10_000 }).toMatch(/2 relays connected/)
      await click(shell, '[data-testid=share-relay-post]')
    }
    const outcomeOf = (relay: TestRelay): Promise<string> =>
      chromeEval<string>(shell, `document.querySelector(${JSON.stringify(row(relay))})?.getAttribute('data-outcome') ?? ''`)

    // One relay takes it, the other refuses and says why.
    refuses.answer = { refuse: 'blocked: not from this key' }
    await post()
    await expect.poll(() => outcomeOf(refuses), { timeout: 10_000 }).toBe('refused')
    expect(await outcomeOf(takes)).toBe('accepted')
    expect(await text(shell, row(takes))).toMatch(/Accepted\./)
    expect(await text(shell, row(refuses)), 'the relay’s reason, quoted').toMatch(/Refused\. The relay said: “blocked: not from this key”/)
    expect(await text(shell, '[data-testid=share-relay-note]')).toMatch(/Accepted by 1 of 2 relays/)
    await shot(shell, 'share-top')
    await shot(shell, 'share-replies', '.sh-section--exposes')
    await pressEscape(shell)

    // A relay that cannot read what it was sent answers with a NOTICE naming
    // no event. That is still an answer to this post, and it is not a yes.
    refuses.answer = { notice: 'message too large or not text' }
    await post()
    await expect.poll(() => outcomeOf(refuses), { timeout: 10_000 }).toBe('refused')
    expect(await text(shell, row(refuses))).toMatch(/message too large or not text/)
    // The relay that already holds it says so, and that counts as taken.
    expect(await text(shell, row(takes))).toMatch(/Accepted/)
    await pressEscape(shell)

    // Both take it: the short sentence, and only then.
    refuses.answer = 'accept'
    await post()
    await expect.poll(() => text(shell, '[data-testid=share-relay-note]'), { timeout: 10_000 }).toMatch(/^Posted to 2 relays\.$/)
    const result = await shell.postToRelays(hash)
    expect(result.posted, 'posted counts relays that accepted').toBe(2)
  } finally {
    await shell.close()
    await takes.close()
    await refuses.close()
  }
})

test('a relay that says nothing is reported as no answer', async () => {
  const relay = await startRelay()
  const shell = await launchShell()
  try {
    await shell.addRelay(relay.url)
    await connected(shell, 1)
    const { outcome } = await shell.compose(NAMETAG.toString('base64'), 'nametag')
    relay.answer = 'silent'
    const result = await shell.postToRelays(outcome.envelopeHash as string)
    expect(result.posted).toBe(0)
    expect(result.replies).toEqual([{ url: relay.url, outcome: 'no-answer', message: '' }])
  } finally {
    await shell.close()
    await relay.close()
  }
})

test('Relays lists what you have posted, and takes a post down', async () => {
  const relay = await startRelay()
  const shell = await launchShell()
  try {
    await shell.addRelay(relay.url)
    await connected(shell, 1)
    const first = await shell.compose(NAMETAG.toString('base64'), 'nametag')
    expect((await shell.postToRelays(first.outcome.envelopeHash as string)).posted).toBe(1)
    // Someone else's letter on the same relay is not yours to see here.
    const other = await person(shell, 'Somebody else')
    void other
    expect(relay.received.length).toBe(1)

    await chromeEval(shell, `window.__shellChrome.openRelays()`)
    await expect.poll(() => text(shell, '[data-testid=relay-counts]'), { timeout: 10_000 }).toMatch(/letters? received from it, 0 discarded/)
    expect(await chromeEval<number>(shell, `document.querySelectorAll('[data-testid=relay-mine-post]').length`), 'nothing is asked until asked for').toBe(0)
    await click(shell, '[data-testid=relay-mine-show]')
    await expect.poll(() => chromeEval<number>(shell, `document.querySelectorAll('[data-testid=relay-mine-post]').length`), { timeout: 10_000 }).toBe(1)
    expect(await chromeEval<string>(shell, `document.querySelector('[data-testid=relay-mine-post]').getAttribute('data-envelope-hash')`)).toBe(
      first.outcome.envelopeHash
    )
    expect(await text(shell, '[data-testid=relays-modal]')).toMatch(/anyone who already received it keeps their copy/i)
    await shot(shell, 'relays-top')
    await shot(shell, 'relays-mine', '[data-testid=relay-mine-show]')

    // A relay that will not do it says so, and the post stays listed.
    relay.answer = { refuse: 'blocked: this relay keeps everything' }
    await click(shell, '[data-testid=relay-mine-remove]')
    await expect.poll(() => text(shell, '[data-testid=relay-mine-result]'), { timeout: 10_000 }).toMatch(/Refused\. The relay said: “blocked: this relay keeps everything”/)
    expect(relay.received.length).toBe(1)

    relay.answer = 'accept'
    await click(shell, '[data-testid=relay-mine-remove]')
    await expect.poll(() => relay.received.length, { timeout: 10_000 }).toBe(0)
    await expect.poll(() => chromeEval<number>(shell, `document.querySelectorAll('[data-testid=relay-mine-post]').length`), { timeout: 10_000 }).toBe(0)
    expect(await text(shell, '[data-testid=relay-mine-list]')).toMatch(/Nothing of yours is on this relay/)
    // Taking it off the relay does not take it out of the library.
    expect((await shell.feed({ type: 'nametag' })).some((r) => r.envelopeHash === first.outcome.envelopeHash)).toBe(true)
  } finally {
    await shell.close()
    await relay.close()
  }
})

test('People gives each person one row: your name, theirs, the address, what you hold, what you can do', async () => {
  const shell = await launchShell()
  try {
    const ada = await person(shell, 'Ada')
    await person(shell, 'Grace Hopper')
    await shell.setPetname('eth-eip191', ada.key, 'Ada from work', 'met at the conference')
    await chromeEval(shell, `window.__shellChrome.openPeople()`)
    const row = `[data-testid=people-list] [data-author-key="${ada.key}"]`
    await expect.poll(() => text(shell, `${row} .ppl-c-name`), { timeout: 10_000 }).toMatch(/Ada from work/)
    // Your name for them, theirs in its own column, and the address a name is not.
    expect(await text(shell, `${row} .ppl-c-self`)).toBe('“Ada”')
    expect((await text(shell, `${row} .ppl-c-addr`)).toLowerCase()).toBe(`0x${ada.key.slice(0, 6)}…${ada.key.slice(-4)}`)
    expect(await text(shell, `${row} .ppl-c-letters`)).toBe('1 letter')
    expect(await text(shell, `${row} .ppl-c-actions`)).toMatch(/Rename….*Vouch….*Write privately….*Subscribe…/)
    // Every row is the same shape: the count is in the same column whether or
    // not the key has a name.
    const lefts = await chromeEval<number[]>(shell, `[...document.querySelectorAll('[data-testid=people-letters]')].map((e) => Math.round(e.getBoundingClientRect().right))`)
    expect(lefts.length).toBe(2)
    expect(new Set(lefts).size, 'one column').toBe(1)
    await shot(shell, 'people')
  } finally {
    await shell.close()
  }
})

test('a forum that admits by proof says so in the list, with how many it admits', async () => {
  const shell = await launchShell()
  try {
    expect((await shell.ingest(await gatedGroupBundle())).status).toBe('valid')
    await chromeEval(shell, `void window.__shellChrome.openForums()`)
    const item = '[data-testid=forum-item][data-gated=true]'
    await expect.poll(() => text(shell, `${item} [data-testid=forum-item-meta]`), { timeout: 10_000 }).toMatch(/0 posts · 0 admitted, you are not one of them/)
    expect(await text(shell, `${item} [data-testid=forum-item-rule]`)).toMatch(/Admits by a passport proof: aged 18 or over, a citizen of one of AUS, NZL/)
    expect(await text(shell, item), 'a roster is not how this forum counts its members').not.toMatch(/on the roster/)
  } finally {
    await shell.close()
  }
})

test('a relay that will not connect says why', async () => {
  const relay = await startRelay()
  const shell = await launchShell()
  try {
    await shell.addRelay(relay.url)
    await connected(shell, 1)
    await relay.close()
    await chromeEval(shell, `window.__shellChrome.openRelays()`)
    const why = `[data-relay-url="${relay.url}"] [data-testid=relay-why]`
    await expect.poll(() => text(shell, why), { timeout: 30_000 }).toMatch(/Nothing is listening at 127\.0\.0\.1 on port \d+\. The relay may be down\. Souspli tries again every few seconds\./)
  } finally {
    await shell.close()
  }
})
