import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, launchShell, buildBundle, ethSigner, secp256k1 } from './helpers.js'

// Organize says what the library takes on disk, as the disk has it.

function onDisk(dir: string): number {
  let n = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n += onDisk(join(dir, e.name))
    else if (e.isFile()) n += statSync(join(dir, e.name)).size
  }
  return n
}

test('Organize shows what the library takes on disk, by what it is for', async () => {
  const shell = await launchShell()
  try {
    await shell.ingest(
      await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
        type: 'article',
        program: new TextEncoder().encode('<!doctype html><p>a letter</p>'),
        attachments: { 'big.bin': new Uint8Array(300_000).fill(7) },
        args: new Map([['title', 'a heavy letter']])
      })
    )
    const use = await shell.app.evaluate(async (electron) => {
      const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))!
      return (await wc.executeJavaScript(`window.shell.storage()`)) as Record<string, number>
    })
    // The parts are the disk's own figures and add up to the whole.
    expect(use.contents).toBe(onDisk(join(shell.userDataDir, 'library', 'blobs')))
    expect(use.originals).toBe(onDisk(join(shell.userDataDir, 'seeds')))
    expect(use.contents).toBeGreaterThan(300_000)
    expect(use.originals).toBeGreaterThan(300_000)
    expect(use.contents + use.originals + use.index + use.downloads + use.other).toBe(use.total)
    expect(use.other).toBeGreaterThanOrEqual(0)

    const text = await shell.app.evaluate(async (electron) => {
      const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))!
      await wc.executeJavaScript(`window.__shellChrome.selectTab('organize')`)
      for (let i = 0; i < 100; i++) {
        const t = (await wc.executeJavaScript(`document.querySelector('[data-testid=org-storage-total]')?.textContent ?? ''`)) as string
        if (t) return (await wc.executeJavaScript(`document.querySelector('[data-testid=org-storage]').innerText`)) as string
        await new Promise((r) => setTimeout(r, 100))
      }
      return ''
    })
    expect(text).toMatch(/On disk\s+[\d.]+ (kB|MB)/)
    expect(text).toMatch(/Contents\s+[\d.]+ kB/)
    expect(text).toMatch(/Original files\s+[\d.]+ kB/)
  } finally {
    await shell.close()
  }
})
