import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, launchShell, type ShellHandle } from './helpers.js'

// ── Writing a letter with a file too big for memory ──────────────────────────
// A program reads a picked file into memory to attach it, which stops at 32 MB.
// Past that the memo hands the File to the shell by reference
// (bridge.attachFile): the shell copies it into the draft on disk, and the
// bytes never enter the program or cross IPC. Publishing writes the letter to
// a file and admits it from there. The threshold for "too big to hold" is
// lowered here; the file is 40 MB because the memo's own limit is not.

const BIG = { SHELL_BIG_FROM_BYTES: '100000' }
const SIZE = 40 * 1024 * 1024 + 5

type ModeState = { activeMode: 'view' | 'edit'; viewWcId: number | null; editWcId: number | null; previewWcId: number | null } | null
type Hooks = { modeState: () => ModeState; lastConfirm: { summary?: Record<string, unknown> } | null }

function driver(shell: ShellHandle) {
  const modeState = (): Promise<ModeState> => shell.app.evaluate(async (e) => (e.app as unknown as { __shell: Hooks }).__shell.modeState() as never)
  const cage = <T>(js: string, which: 'edit' | 'preview' | 'view' = 'edit'): Promise<T> =>
    shell.app.evaluate(
      async (e, a) => {
        const s = (e.app as unknown as { __shell: Hooks }).__shell.modeState()
        const id = a.which === 'edit' ? s?.editWcId : a.which === 'preview' ? s?.previewWcId : s?.viewWcId
        const wc = id == null ? null : e.webContents.fromId(id)
        if (!wc || wc.isDestroyed()) throw new Error(`no ${a.which} cage`)
        return (await wc.executeJavaScript(a.js)) as never
      },
      { which, js }
    )
  const chrome = <T>(js: string): Promise<T> =>
    shell.app.evaluate(async (e, code) => {
      const wc = e.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
      if (!wc) throw new Error('no chrome')
      return (await wc.executeJavaScript(code)) as never
    }, js)
  /** Choose `path` in a file input of the edit cage, as the OS file chooser would. */
  const chooseFile = (selector: string, path: string): Promise<void> =>
    shell.app.evaluate(
      async (e, a) => {
        const id = (e.app as unknown as { __shell: Hooks }).__shell.modeState()?.editWcId
        const wc = e.webContents.fromId(id!)!
        wc.debugger.attach('1.3')
        try {
          const { root } = (await wc.debugger.sendCommand('DOM.getDocument')) as { root: { nodeId: number } }
          const { nodeId } = (await wc.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: a.selector })) as { nodeId: number }
          await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [a.path] })
        } finally {
          wc.debugger.detach()
        }
      },
      { selector, path }
    )
  const openDraft = async (id: string): Promise<void> => {
    await chrome(`window.__shellChrome.openThing(${JSON.stringify(id)})`)
    await expect.poll(async () => (await modeState())?.activeMode).toBe('edit')
    await expect.poll(() => cage<boolean>(`!!document.getElementById('add-enclosure')`).catch(() => false)).toBe(true)
  }
  return { modeState, cage, chrome, chooseFile, openDraft }
}

test('a file too big to read is handed to the shell, kept with the draft, previewed and published', async () => {
  test.setTimeout(240_000)
  const dir = mkdtempSync(join(tmpdir(), 'shell-bigwrite-'))
  const src = mkdtempSync(join(tmpdir(), 'shell-bigwrite-src-'))
  const film = Buffer.alloc(SIZE)
  for (let i = 0; i < SIZE; i += 4096) film.writeUInt32LE(i, i)
  const filmHash = createHash('sha256').update(film).digest('hex')
  const path = join(src, 'holiday.mp4')
  writeFileSync(path, film)
  const blob = join(dir, 'library', 'blobs', filmHash)
  try {
    let draftId: string
    let shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir, ...BIG } })
    try {
      const d = driver(shell)
      draftId = (await shell.newDraft('starter:memo', { subject: 'The film' })).id!
      await d.openDraft(draftId)
      await d.cage(`document.getElementById('add-enclosure').click()`)
      await d.chooseFile('#encl-file-0', path)
      // The program says it is being added, and then shows it as held, named
      // after the file -- without having read it.
      await expect.poll(() => d.cage<string>(`document.querySelector('#e-encl-0 .e-encl__head').textContent`), { timeout: 60_000 }).toContain('holiday.mp4 · video/mp4 · 40.0 MB')
      expect(await d.cage<string>(`document.getElementById('encl-warn-0').textContent`)).toBe('')
      // In the library's blob store, whole; the original untouched.
      expect(statSync(blob).size).toBe(SIZE)
      expect(statSync(path).size).toBe(SIZE)
      // A draft streamed without the file (typing elsewhere) does not lose it.
      await d.cage(`(() => { var i = document.getElementById('edit-to'); i.value = 'Everyone'; i.dispatchEvent(new Event('input')) })()`)
      await new Promise((r) => setTimeout(r, 1500))
      expect(statSync(blob).size).toBe(SIZE)
    } finally {
      await shell.close()
    }

    // Opened again after a restart: the draft still holds the file, and the
    // program is told so by the shell (name, type, size).
    shell = await launchShell({ extraEnv: { SHELL_USER_DATA_DIR: dir, ...BIG } })
    try {
      const d = driver(shell)
      await d.openDraft(draftId)
      expect(await d.cage(`window.bridge.getArgs().attachments`)).toEqual([{ name: 'encl-1', mime: 'video/mp4', size: SIZE }])
      expect(await d.cage<string>(`document.getElementById('edit-to').value`)).toBe('Everyone')

      // The preview serves it from disk.
      await d.chrome(`document.querySelector('[data-testid=mode-view]').click()`)
      await expect.poll(async () => (await d.modeState())?.previewWcId != null, { timeout: 20_000 }).toBe(true)
      await expect.poll(() => d.cage<string | null>(`window.bridge.getBlob('encl-1')`, 'preview').catch(() => null)).toMatch(/^thing:\/\/.+\/att\/encl-1$/)
      expect(await d.cage<number>(`new Promise((res) => { var v = document.createElement('video'); v.preload = 'metadata'; v.onerror = () => res(v.networkState); v.onloadedmetadata = () => res(-1); v.src = window.bridge.getBlob('encl-1'); setTimeout(() => res(v.networkState), 3000) })`, 'preview')).not.toBe(0)

      // Publish: the confirm states the whole size, and approving makes a letter.
      await d.chrome(`document.querySelector('[data-testid=header-publish]').click()`)
      await expect
        .poll(() => shell.app.evaluate(async (e) => ((e.app as unknown as { __shell: Hooks }).__shell.lastConfirm?.summary?.blobBytes ?? null) as never))
        .toBe(SIZE)
      await d.chrome(`document.querySelector('[data-testid=confirm-approve]').click()`)
      await expect.poll(async () => (await shell.feed()).filter((r) => r.type === 'memo').length, { timeout: 60_000 }).toBe(1)
      const memo = (await shell.feed()).find((r) => r.type === 'memo')!
      expect(memo.title).toBe('The film')
      // The letter as signed is in the seed store, a little bigger than the film; the film is stored once.
      const seeds = readdirSync(join(dir, 'seeds', 'blobs')).map((n) => statSync(join(dir, 'seeds', 'blobs', n)).size).filter((n) => n > SIZE)
      expect(seeds).toHaveLength(1)
      expect(seeds[0]!).toBeLessThan(SIZE + 200_000)
      expect(statSync(blob).size).toBe(SIZE)
      expect(readdirSync(join(dir, 'seeds', 'blobs')).filter((n) => n.startsWith('.tmp-'))).toEqual([])
      // What attachFile refuses. A File made by script lies nowhere on disk...
      await d.chrome(`window.__shellChrome.openThing(${JSON.stringify(memo.envelopeHash)})`)
      await d.chrome(`document.querySelector('[data-testid=mode-edit]').click()`)
      await expect.poll(() => d.cage<boolean>(`!!document.getElementById('encl-file-0')`).catch(() => false)).toBe(true)
      expect(await d.cage(`window.bridge.attachFile('x', new File(['abc'], 'a.txt'))`)).toEqual({ ok: false, reason: 'that is not a file chosen from this computer' })
      expect(await d.cage(`window.bridge.attachFile('x', { name: 'a.txt', path: '/etc/hostname' })`)).toMatchObject({ ok: false })
      // ...and a real one is taken only into a draft: this is the signed memo, opened for editing.
      await d.chooseFile('#encl-file-0', path)
      await expect.poll(() => d.cage<string>(`document.getElementById('encl-warn-0').textContent`)).toBe('Not added: a file this large can only be added to a draft.')
      expect(readdirSync(join(dir, 'library', 'blobs')).filter((n) => n.startsWith('.tmp-'))).toEqual([])

      // It can be shared like any letter.
      expect(typeof (await shell.seedStart(memo.envelopeHash as string)).magnet).toBe('string')
    } finally {
      await shell.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(src, { recursive: true, force: true })
  }
})
