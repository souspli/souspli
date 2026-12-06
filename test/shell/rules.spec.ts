import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, type ShellHandle } from './helpers.js'

// ── Filing rules ─────────────────────────────────────────────────────────────
// Hundreds of articles arrive from the same few senders. Filing them by hand
// is the work a rule does instead: letters from this sender (or of this type,
// or from this feed -- see subscribe.spec) go in that folder with those tags,
// as they arrive. Where you put a letter yourself always outranks a rule.

const enc = new TextEncoder()
const page = (words: string): Uint8Array => enc.encode(`<!doctype html><title>t</title><p>${words}</p>`)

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

type Signer = ReturnType<typeof ethSigner>
const someone = (): Signer => ethSigner(secp256k1.utils.randomSecretKey())

async function letter(signer: Signer, title: string, type = 'article'): Promise<{ hash: string; key: string }> {
  const bundle = await buildBundle(signer, { type, program: page('words'), args: new Map([['title', title]]) })
  const outcome = await shell.ingest(bundle)
  expect(outcome.status).toBe('valid')
  return { hash: outcome.envelopeHash as string, key: (outcome.author as { k: string }).k }
}

const row = async (hash: string): Promise<Record<string, any>> => (await shell.organizerRows()).find((r) => r.envelopeHash === hash)!
const folder = async (name: string, parentId: number | null = null): Promise<number> =>
  (await shell.filing({ do: 'folder-create', name, parentId })).folder.id

test('a rule files and tags what arrives from a sender, and nothing else', async () => {
  const news = someone()
  const other = someone()
  const first = await letter(news, 'before the rule')
  const inbox = await folder('The Daily')
  expect((await shell.filing({ do: 'rule-save', kind: 'sender', scheme: 'eth-eip191', value: first.key, folderId: inbox, tags: ['News'] })).ok).toBe(true)
  expect(await shell.rules()).toMatchObject([{ kind: 'sender', value: first.key, folderId: inbox, tags: ['news'] }])

  const second = await letter(news, 'after the rule')
  const stranger = await letter(other, 'from someone else')
  expect(await row(second.hash)).toMatchObject({ folderId: inbox, tags: ['news'] })
  expect(await row(stranger.hash)).toMatchObject({ folderId: null, tags: [] })
  expect((await row(first.hash)).folderId, 'a rule is not retroactive until asked').toBeNull()

  expect((await shell.filing({ do: 'rules-apply' })).changed, 'only the one letter it had not seen').toBe(1)
  expect(await row(first.hash)).toMatchObject({ folderId: inbox, tags: ['news'] })
  expect((await shell.filing({ do: 'rules-apply' })).changed, 'and applying again changes nothing').toBe(0)
})

test('where you filed a letter outranks a rule, and tags only accumulate', async () => {
  const news = someone()
  const mine = await folder('Keep')
  const theirs = await folder('Auto')
  const a = await letter(news, 'filed by hand')
  await shell.filing({ do: 'file', hashes: [a.hash], folderId: mine })
  await shell.filing({ do: 'tag', hashes: [a.hash], add: ['starred'] })
  await shell.filing({ do: 'rule-save', kind: 'sender', scheme: 'eth-eip191', value: a.key, folderId: theirs, tags: ['auto'] })
  await shell.filing({ do: 'rule-save', kind: 'type', value: 'article', folderId: null, tags: ['reading'] })

  await shell.filing({ do: 'rules-apply' })
  expect(await row(a.hash), 'still where you put it, with the rules’ tags added').toMatchObject({ folderId: mine, tags: ['auto', 'reading', 'starred'] })

  // Two rules match a new letter: the earlier one files it, both tag it.
  const b = await letter(news, 'new')
  expect(await row(b.hash)).toMatchObject({ folderId: theirs, tags: ['auto', 'reading'] })
  const memo = await letter(someone(), 'a memo', 'memo')
  expect(await row(memo.hash), 'another type, another sender').toMatchObject({ folderId: null, tags: [] })
})

test('a rule is replaced, refused when empty, and follows its folder', async () => {
  const s = await letter(someone(), 'x')
  const top = await folder('Top')
  const inner = await folder('Inner', top)
  const sender = { kind: 'sender', scheme: 'eth-eip191', value: s.key }

  expect((await shell.filing({ do: 'rule-save', ...sender, folderId: null, tags: [] })).ok, 'nothing to give').toBe(false)
  expect((await shell.filing({ do: 'rule-save', ...sender, folderId: 9999, tags: [] })).ok, 'no such folder').toBe(false)
  expect((await shell.filing({ do: 'rule-save', kind: 'sender', scheme: 'eth-eip191', value: 'NOT HEX', folderId: top })).ok).toBe(false)
  expect((await shell.filing({ do: 'rule-save', kind: 'everything', value: 'x', folderId: top })).ok).toBe(false)

  await shell.filing({ do: 'rule-save', ...sender, folderId: top, tags: [] })
  await shell.filing({ do: 'rule-save', ...sender, folderId: inner, tags: [] })
  expect(await shell.rules(), 'one rule per sender: the second replaces the first').toHaveLength(1)

  // Removing the folder a rule files into: the rule files into where it was.
  await shell.filing({ do: 'folder-delete', id: inner })
  expect((await shell.rules())[0].folderId).toBe(top)
  await shell.filing({ do: 'folder-delete', id: top })
  expect(await shell.rules(), 'and with nowhere left to file and nothing to tag, it is gone').toEqual([])
})

test('rules are made and removed in the organizer', async () => {
  const news = someone()
  const a = await letter(news, 'one')
  await letter(news, 'two')
  await shell.setPetname('eth-eip191', a.key, 'The Daily')
  const inbox = await folder('Daily')
  const Q = (id: string): string => `document.querySelector('[data-testid="${id}"]')`
  await chromeEval(`${Q('organizer-open')}.click()`)
  await expect.poll(() => chromeEval<string | null>(`${Q('organizer-page')}.getAttribute('data-loaded')`)).not.toBeNull()

  await chromeEval(`${Q('org-rules-open')}.click()`)
  await expect.poll(() => chromeEval<boolean>(`${Q('org-rules')} !== null`)).toBe(true)
  const options = await chromeEval<string[]>(`[...${Q('org-rule-when')}.options].map((o) => o.textContent)`)
  expect(options, 'what the library holds: the sender by your name for it, and the type').toEqual(['From The Daily', 'Type “article”'])
  await chromeEval(`(() => { ${Q('org-rule-folder')}.value = '${inbox}'; ${Q('org-rule-tags')}.value = 'news'; ${Q('org-rule-add')}.click() })()`)
  await expect.poll(async () => (await shell.rules()).length).toBe(1)
  await expect
    .poll(async () => (await shell.organizerRows()).filter((r) => r.folderId === inbox).length, { message: 'applied to the letters already held' })
    .toBe(2)

  await chromeEval(`${Q('org-rules-open')}.click()`)
  await expect.poll(() => chromeEval<string>(`${Q('org-rule')}?.textContent ?? ''`)).toContain('From The Daily')
  expect(await chromeEval<string>(`${Q('org-rule')}.textContent`)).toContain('folder Daily · tag news')
  await chromeEval(`${Q('org-rule-remove')}.click()`)
  await expect.poll(async () => (await shell.rules()).length).toBe(0)
  expect((await shell.organizerRows()).filter((r) => r.folderId === inbox).length, 'removing a rule un-files nothing').toBe(2)
})
