import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  test,
  expect,
  launchShell,
  buildSealedBundle,
  ethSigner,
  jsToCbor,
  secp256k1,
  schnorr,
  fromHex,
  type ShellHandle
} from './helpers.js'
import { startRelay, type TestRelay } from './relay-server.js'
import { buildBundle as formatBuildBundle, buildSealedBundle as formatBuildSealedBundle, toHex } from '../../src/format/index.js'
import { eventId, NOSTR_ENC_SCHEME, THING_KIND, type NostrEvent } from '../../src/shell/nostr/event.js'

// ── Send with a comment ──────────────────────────────────────────────────────
// A letter you hold, your words about it, sealed to one person. The letter
// rides inside when it fits a relay event; when it cannot, the comment says
// where it can be fetched. Either way the recipient gets the AUTHOR's letter
// (same hash, same signature) and only when they press for it.

const NAMETAG = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'nametag.html')))
const COMMENT = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'samples', 'comment.html')))
const WORDS = 'look at the third paragraph'
const SECRET = 'the key is under the third stone'

let relay: TestRelay
let server: Server
let base = ''
let routes = new Map<string, Buffer>()
let hits: string[] = []
let alice: ShellHandle
let bob: ShellHandle
let bobEk = ''

async function chromeEval<T>(shell: ShellHandle, js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}
const q = (testid: string): string => `document.querySelector('[data-testid=${testid}]')`

const hook = <T>(shell: ShellHandle, name: string, arg: unknown): Promise<T> =>
  shell.app.evaluate(
    async (electron, a) => {
      const s = (electron.app as unknown as { __shell: Record<string, (x: unknown) => unknown> }).__shell
      return (await s[a.name]!(a.arg)) as never
    },
    { name, arg }
  )
const plan = (shell: ShellHandle, hash: string): Promise<Record<string, any>> => hook(shell, 'forwardPlan', hash)
const send = (shell: ShellHandle, p: Record<string, unknown>): Promise<Record<string, any>> => hook(shell, 'sendWithComment', p)
const openEnclosed = (shell: ShellHandle, hash: string): Promise<Record<string, any>> => hook(shell, 'openEnclosed', hash)

const holds = async (shell: ShellHandle, hash: string): Promise<boolean> =>
  (await shell.organizerRows()).some((r) => r.envelopeHash === hash)

async function connected(shell: ShellHandle): Promise<void> {
  expect((await shell.addRelay(relay.url)).error ?? null).toBeNull()
  await expect
    .poll(async () => (await shell.relays()).relays.filter((r) => r.state === 'open').length, { timeout: 15_000 })
    .toBe(1)
}

/** The comment that arrived about `about`, once it has. */
async function arrival(shell: ShellHandle, about: string): Promise<Record<string, any>> {
  let row: Record<string, any> | undefined
  await expect
    .poll(
      async () => {
        row = (await shell.feed({ limit: 200 })).find((r) => r.type === 'comment' && r.sealed === true)
        return !!row
      },
      { timeout: 20_000 }
    )
    .toBe(true)
  // And it is about that letter: the header says so, as a claim.
  const opened = await shell.openThing(row!.envelopeHash as string)
  expect((opened.header as { replyTo?: string } | undefined)?.replyTo ?? (opened as { replyTo?: string }).replyTo).toBe(about)
  return row!
}

async function shot(shell: ShellHandle, name: string): Promise<void> {
  const dir = process.env.ORGANIZER_SHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await new Promise((r) => setTimeout(r, 500))
  const png = await shell.app.evaluate(async (electron) => {
    const wc = electron.webContents
      .getAllWebContents()
      .find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    return (await wc!.capturePage()).toPNG().toString('base64')
  })
  writeFileSync(join(dir, `${name}.png`), Buffer.from(png, 'base64'))
}

test.beforeEach(async () => {
  test.setTimeout(120_000)
  routes = new Map()
  hits = []
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    hits.push(path)
    const body = routes.get(path)
    if (!body) {
      res.writeHead(404).end('no route')
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) })
    res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  relay = await startRelay()
  alice = await launchShell()
  bob = await launchShell()
  await connected(alice)
  await connected(bob)
  // Bob posts a public letter; Alice learns his private-letter key from it.
  const hello = await bob.compose(Buffer.from(NAMETAG).toString('base64'), 'nametag')
  expect((await bob.postToRelays(hello.outcome.envelopeHash as string)).posted).toBe(1)
  await expect.poll(() => holds(alice, hello.outcome.envelopeHash as string), { timeout: 15_000 }).toBe(true)
  bobEk = (await bob.identity()).nostrPubkey
})

test.afterEach(async () => {
  await alice?.close()
  await bob?.close()
  await relay?.close()
  await new Promise<void>((r) => server.close(() => r()))
})

test('a small letter travels inside the sealed comment, from the dialog to the recipient’s library', async () => {
  const carol = secp256k1.utils.randomSecretKey()
  const tar = await formatBuildBundle(ethSigner(carol), { program: NAMETAG, type: 'nametag', args: jsToCbor({ name: 'Carol' }) })
  const original = (await alice.ingest(tar)).envelopeHash as string
  expect((await plan(alice, original)).mode).toBe('enclosed')

  // ── The dialog. ─────────────────────────────────────────────────────────
  await chromeEval(alice, `void window.__shellChrome.sendWithComment(${JSON.stringify(original)})`)
  await expect.poll(() => chromeEval<boolean>(alice, `!!${q('org-send')}`), { timeout: 15_000 }).toBe(true)
  expect(await chromeEval<boolean>(alice, `${q('org-send-ok')}.disabled`), 'nobody chosen, nothing written').toBe(true)
  expect(await chromeEval<string>(alice, `${q('org-send-how')}.getAttribute('data-mode')`)).toBe('enclosed')
  expect(await chromeEval<string>(alice, `${q('org-send-how')}.textContent`)).toMatch(/travels inside your sealed comment/)
  expect(await chromeEval<string>(alice, `${q('org-send-terms')}.textContent`)).toMatch(/they can pass on both your comment and the letter/)
  // Bob is offered by address; Alice herself is not.
  const options = await chromeEval<string[]>(alice, `[...${q('org-send-to')}.options].filter((o) => o.value && !o.disabled).map((o) => o.value)`)
  expect(options).toHaveLength(1)
  await shot(alice, 'send-empty')
  await chromeEval(
    alice,
    `(() => { const s = ${q('org-send-to')}; s.value = ${JSON.stringify(options[0])}; s.dispatchEvent(new Event('change')) })()`
  )
  await chromeEval(
    alice,
    `(() => { const t = ${q('org-send-comment')}; t.value = ${JSON.stringify(WORDS)}; t.dispatchEvent(new Event('input')) })()`
  )
  await expect.poll(() => chromeEval<boolean>(alice, `${q('org-send-ok')}.disabled`), { timeout: 10_000 }).toBe(false)
  await shot(alice, 'send-ready')
  const before = relay.received.length
  await chromeEval(alice, `${q('org-send-ok')}.click()`)
  await expect.poll(() => chromeEval<boolean>(alice, `!!${q('org-send')}`), { timeout: 20_000 }).toBe(false)

  // ── What the relay saw: one sealed event, no words, neither hash. ───────
  await expect.poll(() => relay.received.length, { timeout: 10_000 }).toBe(before + 1)
  const ev = relay.received[before]!
  expect(ev.tags.map((t) => t[0])).toEqual(['t', 'x', 'thing-type'])
  const bytes = Buffer.from(ev.content, 'base64')
  expect(bytes.length).toBeLessThanOrEqual(32 * 1024)
  for (const leak of [WORDS, 'Carol', original]) expect(bytes.includes(Buffer.from(leak)), leak).toBe(false)
  expect(bytes.includes(Buffer.from(original, 'hex'))).toBe(false)

  // ── Bob: the comment arrives; the letter is not his until he asks. ──────
  const comment = await arrival(bob, original)
  expect(comment.sealed).toBe(true)
  expect(await holds(bob, original), 'nothing admitted on arrival').toBe(false)
  await chromeEval(bob, `void window.__shellChrome.openThing(${JSON.stringify(comment.envelopeHash)})`)
  await expect.poll(() => chromeEval<string | null>(bob, `${q('header-enclosed')}?.getAttribute('data-how') ?? null`), { timeout: 15_000 }).toBe('enclosed')
  expect(await chromeEval<string>(bob, `${q('header-replyto')}.getAttribute('data-known')`)).toBe('0')
  await shot(bob, 'received-enclosed')
  await chromeEval(bob, `${q('header-enclosed')}.click()`)
  await expect.poll(() => holds(bob, original), { timeout: 15_000 }).toBe(true)
  const got = (await bob.organizerRows()).find((r) => r.envelopeHash === original)!
  expect(got.authorKey, 'by its author, not by who sent it on').toBe(toHex(ethSigner(carol).pubkey))
  expect(got.sealed).toBe(false)
  // Alice keeps her own copy of what she sent, and can read it.
  expect((await alice.feed({ limit: 200 })).some((r) => r.envelopeHash === comment.envelopeHash)).toBe(true)
  expect(hits, 'nothing was fetched from anywhere').toEqual([])
})

test('a letter too large to enclose goes as a pointer, fetched only when the recipient presses', async () => {
  // Over the cap on its own, so it can only have arrived by a pointer.
  const pub = secp256k1.utils.randomSecretKey()
  const pubNostr = schnorr.utils.randomSecretKey()
  const big = await formatBuildBundle(ethSigner(pub), {
    program: NAMETAG,
    type: 'nametag',
    args: jsToCbor({ name: 'A long read' }),
    attachments: new Map([['body.bin', { bytes: Uint8Array.from({ length: 48 * 1024 }, (_, i) => (i * 7) & 0xff) }]]),
    enc: { e: NOSTR_ENC_SCHEME, ek: schnorr.getPublicKey(pubNostr) }
  })
  routes.set('/big.thing', Buffer.from(big))
  const original = (await bob.admit(big)).envelopeHash as string

  // Held without a pointer: nowhere to send anyone, and the dialog says so.
  const loner = await launchShell()
  try {
    await connected(loner)
    expect((await loner.ingest(big)).status).toBe('valid')
    expect((await plan(loner, original)).mode).toBe('bare')
  } finally {
    await loner.close()
  }

  // Alice gets it the way a reader does: a pointer on the relay, then Fetch.
  const unsigned = {
    pubkey: toHex(schnorr.getPublicKey(pubNostr)),
    created_at: Math.floor(Date.now() / 1000),
    kind: THING_KIND,
    tags: [['t', 'thing'], ['x', original], ['thing-type', 'nametag'], ['thing-fetch', `${base}/big.thing`]],
    content: ''
  }
  const id = eventId(unsigned)
  const ev: NostrEvent = { ...unsigned, id, sig: toHex(await schnorr.sign(fromHex(id), pubNostr)) }
  relay.broadcast(ev)
  await expect.poll(async () => (await alice.offers()).some((o) => o.envelopeHash === original), { timeout: 15_000 }).toBe(true)
  expect((await alice.fetchOffer(original)).status).toBe('valid')
  expect(hits).toEqual(['/big.thing'])

  expect((await plan(alice, original)).mode).toBe('pointer')
  // Agreeing to one way of travelling is not agreeing to another.
  expect(await send(alice, { hash: original, to: bobEk, comment: WORDS, expectMode: 'enclosed' })).toEqual({ changed: 'pointer' })
  const sent = await send(alice, { hash: original, to: bobEk, comment: WORDS, expectMode: 'pointer' })
  expect(sent).toMatchObject({ ok: true, mode: 'pointer', posted: 1 })

  const comment = await arrival(bob, original)
  await new Promise((r) => setTimeout(r, 1_000))
  expect(hits, 'arriving fetched nothing').toEqual(['/big.thing'])
  expect(await holds(bob, original)).toBe(false)
  await chromeEval(bob, `void window.__shellChrome.openThing(${JSON.stringify(comment.envelopeHash)})`)
  await expect.poll(() => chromeEval<string | null>(bob, `${q('header-enclosed')}?.getAttribute('data-how') ?? null`), { timeout: 15_000 }).toBe('fetch')
  expect(await chromeEval<string>(bob, `${q('header-enclosed')}.textContent`)).toBe('Fetch that letter')
  expect(hits, 'nor did opening the comment').toEqual(['/big.thing'])
  await shot(bob, 'received-pointer')
  await chromeEval(bob, `${q('header-enclosed')}.click()`)
  await expect.poll(() => holds(bob, original), { timeout: 15_000 }).toBe(true)
  expect(hits).toEqual(['/big.thing', '/big.thing'])
})

test('a sealed letter is re-sealed to the recipient: they read the author’s letter, and nobody else can', async () => {
  const carol = secp256k1.utils.randomSecretKey()
  const aliceEk = (await alice.identity()).nostrPubkey
  const tar = await buildSealedBundle(ethSigner(carol), [fromHex(aliceEk)], {
    program: NAMETAG,
    type: 'nametag',
    args: jsToCbor({ name: SECRET })
  })
  const original = (await alice.ingest(tar)).envelopeHash as string
  const p = await plan(alice, original)
  expect(p).toMatchObject({ mode: 'enclosed', sealed: true })

  // The dialog says what handing on a sealed letter means.
  await chromeEval(alice, `void window.__shellChrome.sendWithComment(${JSON.stringify(original)})`)
  await expect.poll(() => chromeEval<boolean>(alice, `!!${q('org-send')}`), { timeout: 15_000 }).toBe(true)
  expect(await chromeEval<string>(alice, `${q('org-send-warn')}.textContent`)).toMatch(/was sealed to you.*its author is not told/)
  await shot(alice, 'send-sealed')

  const eve = await launchShell()
  try {
    await connected(eve)
    const before = relay.received.length
    expect(await send(alice, { hash: original, to: bobEk, comment: WORDS, expectMode: 'enclosed' })).toMatchObject({ ok: true, mode: 'enclosed' })
    await expect.poll(() => relay.received.length, { timeout: 10_000 }).toBe(before + 1)
    const bytes = Buffer.from(relay.received[before]!.content, 'base64')
    for (const leak of [SECRET, WORDS]) expect(bytes.includes(Buffer.from(leak)), leak).toBe(false)

    const comment = await arrival(bob, original)
    expect((await openEnclosed(bob, comment.envelopeHash)).open).toBe(original)
    const got = (await bob.organizerRows()).find((r) => r.envelopeHash === original)!
    expect(got.sealed).toBe(true)
    expect(got.authorKey).toBe(toHex(ethSigner(carol).pubkey))
    expect((await bob.openThing(original)).error ?? null, 'and it opens').toBeNull()

    // A third reader on the same relay received the same event and kept nothing.
    await new Promise((r) => setTimeout(r, 1_500))
    const eveRows = await eve.organizerRows()
    expect(eveRows.some((r) => r.envelopeHash === original || r.envelopeHash === comment.envelopeHash)).toBe(false)
    // The secret is nowhere in the clear on Bob's disk.
    expect(bob.scanUserData(new TextEncoder().encode(SECRET))).toEqual([])
  } finally {
    await eve.close()
  }
})

test('an enclosure that is not the letter named is refused, and nothing of it is kept', async () => {
  const mallory = secp256k1.utils.randomSecretKey()
  const named = 'ab'.repeat(32)
  const other = await formatBuildBundle(ethSigner(mallory), { program: NAMETAG, type: 'nametag', args: jsToCbor({ name: 'Not it' }) })
  const otherHash = (await alice.admit(other)).envelopeHash as string
  const tampered = new Uint8Array(other)
  tampered[tampered.length - 1500] ^= 1

  for (const [label, enclosed] of [['a different letter', other], ['broken bytes', tampered]] as const) {
    const about = label === 'broken bytes' ? otherHash : named
    const tar = await formatBuildSealedBundle(ethSigner(mallory), [fromHex(bobEk)], {
      program: COMMENT,
      type: 'comment',
      args: jsToCbor({ body: label, replyTo: about }),
      attachments: new Map([['enclosed.thing', { bytes: enclosed }]])
    })
    const comment = (await bob.ingest(tar)).envelopeHash as string
    const r = await openEnclosed(bob, comment)
    expect(r.open, label).toBeUndefined()
    expect(String(r.error), label).not.toBe('undefined')
    expect(await holds(bob, otherHash), label).toBe(false)
  }
})
