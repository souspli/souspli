import { test, expect, launchShell, buildBundle, ethSigner, secp256k1, jsToCbor, type ShellHandle } from './helpers.js'

// ── The workings of forums are filed, not hidden ─────────────────────────────
// Votes, name tags, requests to join and the like are not letters to read, and
// in the inbox they bury the ones that are. Once per library they get folders
// of their own under _philately, with a rule each, and are listed there.

let shell: ShellHandle

test.beforeAll(async () => {
  shell = await launchShell({ extraEnv: { SHELL_NO_PHILATELY: '0' } })
})
test.afterAll(async () => {
  await shell?.close()
})

function ev<T>(js: string): Promise<T> {
  return shell.app.evaluate(async (electron, code) => {
    const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
    if (!wc) throw new Error('no chrome webContents')
    return (await wc.executeJavaScript(code)) as never
  }, js)
}

test('a vote that arrives is filed under _philately and listed there, out of the inbox', async () => {
  const folders = (): Promise<{ id: number; parentId: number | null; name: string }[]> => ev(`window.shell.folders()`)
  await expect.poll(async () => (await folders()).map((f) => f.name).sort(), { timeout: 15_000 }).toEqual([
    '_philately',
    'attestations',
    'ballot votes',
    'join requests',
    'name tags',
    'passport proofs',
    'votes'
  ])
  const signer = ethSigner(secp256k1.utils.randomSecretKey())
  await shell.ingest(await buildBundle(signer, { type: 'article', args: jsToCbor({ title: 'Something to read', body: 'Words.' }) }))
  await shell.ingest(await buildBundle(signer, { type: 'vote', args: jsToCbor({ dir: 'up' }) }))

  const all = await folders()
  const top = all.find((f) => f.name === '_philately')!
  const votes = all.find((f) => f.name === 'votes')!
  expect(votes.parentId).toBe(top.id)
  const types = (folder: number | null): Promise<string[]> => ev(`window.shell.feedPage({ rollUp: true, folder: ${String(folder)}, limit: 50 }).then((p) => p.rows.map((r) => r.type))`)
  expect(await types(null)).toEqual(['article'])
  expect(await types(votes.id)).toEqual(['vote'])
  const counts = await ev<{ folderId: number | null; total: number }[]>(`window.shell.folderCounts()`)
  expect(counts.find((c) => c.folderId === votes.id)?.total).toBe(1)
})
