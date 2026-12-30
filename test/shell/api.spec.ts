import { ed25519 } from '@noble/curves/ed25519.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import { certFingerprint } from '../../src/shell/api/cert.js'
import { authMessage } from '../../src/shell/api/server.js'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── The API, from its page to a program using it ─────────────────────────────
// Off until turned on; listens only where ticked; a key does only what is
// ticked for it; and turning it off closes the door on whoever is inside.

async function chromeEval<T>(shell: ShellHandle, js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}
const q = (testid: string): string => `document.querySelector('[data-testid=${testid}]')`
const text = (shell: ShellHandle, testid: string): Promise<string> => chromeEval(shell, `${q(testid)}?.textContent ?? ''`)

const SECRET = new Uint8Array(32).fill(3)
const KEY_LINE = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.from(ed25519.getPublicKey(SECRET))]).toString('base64')} tester@box`

interface Client {
  ready: Record<string, unknown>
  call(method: string, params?: unknown[]): Promise<Record<string, unknown>>
  closed: Promise<number>
}
function connect(port: number, certPem: string, fingerprint: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, { ca: [certPem] })
    const waiting = new Map<number, (m: Record<string, unknown>) => void>()
    let n = 0
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
    ws.on('error', reject)
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as Record<string, unknown>
      if (m.type === 'hello') {
        const timestamp = Date.now()
        const signature = Buffer.from(ed25519.sign(new TextEncoder().encode(authMessage(String(m.nonce), certFingerprint(certPem), timestamp)), SECRET)).toString('base64')
        return ws.send(JSON.stringify({ type: 'auth', key: fingerprint, timestamp, signature }))
      }
      if (m.type === 'ready') {
        return resolve({ ready: m, closed, call: (method, params) => new Promise((done) => (waiting.set(++n, done), ws.send(JSON.stringify({ id: n, method, params })))) })
      }
      if (m.type === 'error') return reject(new Error(String(m.error)))
      waiting.get(m.id as number)?.(m)
    })
  })
}

test('the API is off until turned on, and a key does only what is ticked for it', async () => {
  const shell = await launchShell()
  try {
    await chromeEval(shell, `window.__shellChrome.selectTab('api')`)
    await expect.poll(() => text(shell, 'api-state')).toBe('Off. Nothing is listening.')
    // Nothing was made for a feature nobody turned on.
    expect(existsSync(join(shell.userDataDir, 'api', 'server.key'))).toBe(false)
    await expect.poll(() => text(shell, 'api-keys')).toContain('No keys. Nobody can sign in.')

    // Not a key: said so, and nothing added.
    await chromeEval(shell, `(() => { ${q('api-key-line')}.value = 'ssh-rsa AAAAB3Nza nope'; ${q('api-key-add')}.click() })()`)
    await expect.poll(() => text(shell, 'api-keys')).toContain('No keys.')

    // A real one, by the form.
    await chromeEval(shell, `(() => { ${q('api-key-name')}.value = 'Tester'; ${q('api-key-line')}.value = ${JSON.stringify(KEY_LINE)}; ${q('api-key-add')}.click() })()`)
    await expect.poll(() => chromeEval<number>(shell, `document.querySelectorAll('[data-testid=api-key]').length`)).toBe(1)
    const fingerprint = await chromeEval<string>(shell, `${q('api-key')}.getAttribute('data-fingerprint')`)
    expect(fingerprint).toMatch(/^SHA256:/)
    // Every permission is there to tick, and none is.
    expect(await chromeEval<number>(shell, `${q('api-key')}.querySelectorAll('[data-permission]').length`)).toBe(14)
    expect(await chromeEval<number>(shell, `${q('api-key')}.querySelectorAll('[data-permission]:checked').length`)).toBe(0)
    await chromeEval(shell, `${q('api-key')}.querySelector('[data-permission=READ]').click()`)
    await expect.poll(() => chromeEval<boolean>(shell, `${q('api-key')}.querySelector('[data-permission=READ]')?.checked === true`)).toBe(true)

    // Listen on this computer only, on a port of the test's choosing.
    const port = 21000 + Math.floor(Math.random() * 20000)
    await chromeEval(shell, `window.shell.apiSet({ port: ${port} })`)
    const loopback = await chromeEval<string>(shell, `window.shell.apiState().then((s) => s.interfaces.find((i) => i.internal && i.addresses.includes('127.0.0.1')).name)`)
    await chromeEval(shell, `window.__shellChrome.selectTab('api')`)
    await chromeEval(shell, `document.querySelector('[data-iface=${JSON.stringify(loopback)}]').click()`)
    await expect.poll(() => chromeEval<string[]>(shell, `window.shell.apiState().then((s) => s.config.interfaces)`)).toEqual([loopback])
    // Still off: ticking where is not turning it on.
    expect(await chromeEval<unknown[]>(shell, `window.shell.apiState().then((s) => s.status.listening)`)).toEqual([])

    await chromeEval(shell, `${q('api-toggle')}.click()`)
    await expect.poll(() => text(shell, 'api-state'), { timeout: 15_000 }).toContain(`wss://127.0.0.1:${port}`)
    const state = await chromeEval<{ certPem: string; fingerprint: string }>(shell, `window.shell.apiState()`)
    expect(await text(shell, 'api-fingerprint')).toBe(state.fingerprint)
    expect(certFingerprint(state.certPem)).toBe(state.fingerprint)

    // A program, with the certificate and the key.
    const client = await connect(port, state.certPem, fingerprint)
    expect(client.ready).toMatchObject({ type: 'ready', name: 'Tester', permissions: ['READ'] })
    const me = await shell.identity()
    expect(await client.call('identity')).toMatchObject({ result: { address: me.address } })
    expect(await client.call('feed', [{}])).toMatchObject({ result: { rows: [], total: 0 } })
    // Not ticked: refused, by name.
    expect(await client.call('perf')).toMatchObject({ error: { code: 'forbidden', message: 'missing PERF permission' } })
    expect(await client.call('relay-add', ['wss://example.invalid'])).toMatchObject({ error: { code: 'forbidden', message: 'missing RELAYS permission' } })
    // The API's own settings are not something it can be asked for at all.
    expect(await client.call('api-set', [{ enabled: true }])).toMatchObject({ error: { code: 'unknown-method' } })
    expect(await client.call('shell:api-key-permissions', [fingerprint, ['DELETE']])).toMatchObject({ error: { code: 'unknown-method' } })
    expect(await client.call('account-export')).toMatchObject({ error: { code: 'unknown-method' } })
    // The page shows who is in and what was asked.
    await expect.poll(() => text(shell, 'api-keys')).toContain('connected')
    await expect.poll(() => text(shell, 'api-activity')).toContain('denied  Tester: perf')

    // Ticked now: allowed at the next call, on the same connection.
    await chromeEval(shell, `${q('api-key')}.querySelector('[data-permission=PERF]').click()`)
    await expect.poll(async () => typeof (await client.call('perf')).result).toBe('string')

    // Off: the program is put out, and the door is shut.
    await chromeEval(shell, `${q('api-toggle')}.click()`)
    await client.closed
    await expect.poll(() => text(shell, 'api-state')).toBe('Off. Nothing is listening.')
    await expect(connect(port, state.certPem, fingerprint)).rejects.toThrow(/ECONNREFUSED/)
  } finally {
    await shell.close()
  }
})

test('the API comes back as it was left', async () => {
  const shell = await launchShell()
  const dir = shell.userDataDir
  const port = 21000 + Math.floor(Math.random() * 20000)
  let state: { certPem: string; fingerprint: string; config: { keys: { fingerprint: string }[] } }
  try {
    const loopback = await chromeEval<string>(shell, `window.shell.apiState().then((s) => s.interfaces.find((i) => i.internal && i.addresses.includes('127.0.0.1')).name)`)
    await chromeEval(shell, `window.shell.apiKeyAdd('Tester', ${JSON.stringify(KEY_LINE)})`)
    state = await chromeEval(shell, `window.shell.apiSet({ enabled: true, port: ${port}, interfaces: [${JSON.stringify(loopback)}] })`)
    await chromeEval(shell, `window.shell.apiKeyPermissions(${JSON.stringify(state.config.keys[0]!.fingerprint)}, ['READ'])`)
  } finally {
    await shell.app.close() // keep the profile
  }
  const again = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir } })
  try {
    // Same certificate, same key, same permissions, listening without anyone opening the page.
    const client = await expect
      .poll(() => connect(port, state.certPem, state.config.keys[0]!.fingerprint).then((c) => c, () => null), { timeout: 15_000 })
      .not.toBeNull()
      .then(() => connect(port, state.certPem, state.config.keys[0]!.fingerprint))
    expect(client.ready).toMatchObject({ name: 'Tester', permissions: ['READ'] })
  } finally {
    await again.close()
  }
})

test('a classified letter is shown only to a key cleared for it', async () => {
  const shell = await launchShell()
  try {
    const letter = async (title: string): Promise<string> =>
      (
        await shell.ingest(
          await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
            type: 'article',
            program: new TextEncoder().encode('<!doctype html><p>a letter</p>'),
            args: new Map([['title', title]])
          })
        )
      ).envelopeHash as string
    const open = await letter('the weather')
    const secret = await letter('the plan')
    const tinman = await letter('the heart')

    // Mark two of them in Organize, by the menu a person uses.
    const choose = (id: string): Promise<void> =>
      shell.app.evaluate((electron, want) => {
        ;(electron.app as unknown as { __shell: { menuChoice: string | null } }).__shell.menuChoice = want
      }, id)
    const classify = async (hash: string, level: number, codewords: string): Promise<void> => {
      const row = `[data-testid="org-row"][data-hash="${hash}"]`
      await expect.poll(() => chromeEval<boolean>(shell, `!!document.querySelector(${JSON.stringify(row)})`)).toBe(true)
      await choose('classify')
      await chromeEval(shell, `document.querySelector(${JSON.stringify(row)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
      await expect.poll(() => chromeEval<boolean>(shell, `!!${q('org-classify-level')}`)).toBe(true)
      await chromeEval(shell, `(() => { ${q('org-classify-level')}.value = '${level}'; ${q('org-classify-codewords')}.value = ${JSON.stringify(codewords)}; ${q('org-classify-ok')}.click() })()`)
      await expect.poll(() => chromeEval<boolean>(shell, `!!document.querySelector(${JSON.stringify(row + ' [data-testid=org-marking]')})`)).toBe(true)
    }
    await chromeEval(shell, `window.__shellChrome.selectTab('organize')`)
    await classify(secret, 2, '')
    await classify(tinman, 2, 'tinman')
    expect(await chromeEval<string>(shell, `document.querySelector('[data-testid="org-row"][data-hash="${tinman}"] [data-testid=org-marking]').textContent`)).toBe('SECRET//TINMAN')
    expect(await chromeEval<string>(shell, `document.querySelector('[data-testid="org-row"][data-hash="${secret}"] [data-testid=org-marking]').textContent`)).toBe('SECRET')
    // A codeword that is not one is refused, and the dialog stays.
    await choose('classify')
    await chromeEval(shell, `document.querySelector('[data-testid="org-row"][data-hash="${open}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
    await expect.poll(() => chromeEval<boolean>(shell, `!!${q('org-classify-level')}`)).toBe(true)
    await chromeEval(shell, `(() => { ${q('org-classify-codewords')}.value = 'tin/man'; ${q('org-classify-ok')}.click() })()`)
    await new Promise((r) => setTimeout(r, 300))
    expect(await chromeEval<boolean>(shell, `!!${q('org-classify-level')}`)).toBe(true)
    await chromeEval(shell, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)

    // A key that may read and export, cleared for nothing.
    const port = 21000 + Math.floor(Math.random() * 20000)
    const loopback = await chromeEval<string>(shell, `window.shell.apiState().then((s) => s.interfaces.find((i) => i.internal && i.addresses.includes('127.0.0.1')).name)`)
    await chromeEval(shell, `window.shell.apiKeyAdd('Tester', ${JSON.stringify(KEY_LINE)})`)
    const state = await chromeEval<{ certPem: string; config: { keys: { fingerprint: string }[] } }>(shell, `window.shell.apiSet({ enabled: true, port: ${port}, interfaces: [${JSON.stringify(loopback)}] })`)
    const fingerprint = state.config.keys[0]!.fingerprint
    await chromeEval(shell, `window.shell.apiKeyPermissions(${JSON.stringify(fingerprint)}, ['READ', 'EXPORT', 'CLASSIFY'])`)
    await chromeEval(shell, `window.__shellChrome.selectTab('api')`)
    await expect.poll(() => chromeEval<boolean>(shell, `!!${q('api-clearance-level')}`)).toBe(true)

    const client = await expect
      .poll(() => connect(port, state.certPem, fingerprint).then((c) => c, () => null), { timeout: 15_000 })
      .not.toBeNull()
      .then(() => connect(port, state.certPem, fingerprint))
    const feed = async (): Promise<string[]> => ((await client.call('feed', [{}])).result as { rows: { envelopeHash: string }[] }).rows.map((r) => r.envelopeHash).sort()
    expect(client.ready.clearance).toEqual({ level: 'UNCLASSIFIED', codewords: [], levels: ['UNCLASSIFIED', 'CLASSIFIED', 'SECRET', 'TOP SECRET'] })
    expect(await feed()).toEqual([open])
    expect(await client.call('export', [secret])).toMatchObject({ error: { code: 'failed', message: 'no such letter' } })
    expect(await client.call('markings')).toMatchObject({ result: [] })

    // Cleared to SECRET, on the page: the next call has the SECRET letter, and still not the codeword one.
    await chromeEval(shell, `(() => { const s = ${q('api-clearance-level')}; s.value = '2'; s.dispatchEvent(new Event('change')) })()`)
    await expect.poll(feed).toEqual([open, secret].sort())
    expect(await client.call('clearance')).toMatchObject({ result: { level: 'SECRET', codewords: [] } })
    expect(((await client.call('export', [secret])).result as { base64?: string }).base64).toBeTruthy()

    // Read into TINMAN up to SECRET.
    await chromeEval(shell, `(() => { ${q('api-codeword-new')}.value = 'tinman'; ${q('api-codeword-new-level')}.value = '2'; ${q('api-codeword-add')}.click() })()`)
    await expect.poll(feed).toEqual([open, secret, tinman].sort())
    expect(await client.call('clearance')).toMatchObject({ result: { level: 'SECRET', codewords: [{ codeword: 'TINMAN', level: 'SECRET' }] } })
    expect(await client.call('markings', [[tinman]])).toMatchObject({ result: [{ envelopeHash: tinman, banner: 'SECRET//TINMAN' }] })

    // The key marks one itself, within its clearance and not beyond.
    expect(await client.call('classify', [[open], { level: 'CLASSIFIED', codewords: ['TINMAN'] }])).toMatchObject({ result: { marked: 1, banner: 'CLASSIFIED//TINMAN' } })
    expect(await client.call('classify', [[open], { level: 'TOP SECRET' }])).toMatchObject({ error: { message: 'this key is not cleared for TOP SECRET' } })

    // Read out of TINMAN again: both codeword letters are gone from its world.
    await chromeEval(shell, `document.querySelector('[data-testid=api-codeword][data-codeword=TINMAN] button').click()`)
    await expect.poll(feed).toEqual([secret])
  } finally {
    await shell.close()
  }
})
