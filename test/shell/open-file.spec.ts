import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication } from '@playwright/test'
import { test, expect, buildBundle, ethSigner, secp256k1 } from './helpers.js'

// ── Opening a .thing from the desktop ────────────────────────────────────────
// Double-clicking a bundle hands its path to the shell: on Windows/Linux in
// argv (and via `second-instance` when a shell is already running), on macOS
// as an `open-file` event. However it arrives, the bytes go through the SAME
// admission gate as a pasted or fetched bundle — a file is not more trusted
// for having been double-clicked.

const SHELL_MAIN = join(__dirname, '..', '..', 'out', 'main', 'shell', 'main.js')
const NAMETAG = readFileSync(join(__dirname, '..', '..', 'samples', 'nametag.html'))

async function poll<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value: T | undefined
    try {
      value = await fn()
      if (pred(value)) return value
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) throw new Error(`poll timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

const ready = async (app: ElectronApplication): Promise<void> => {
  await poll(
    () => app.evaluate(async (e) => Boolean((e.app as unknown as { __shell?: { ready?: boolean } }).__shell?.ready)),
    (v) => v
  )
}

const feedOf = (app: ElectronApplication): Promise<Record<string, unknown>[]> =>
  app.evaluate(async (e) => {
    const s = (e.app as unknown as { __shell: { feed: () => Record<string, unknown>[] } }).__shell
    return s.feed() as never
  })

const lastFileOpen = (app: ElectronApplication): Promise<Record<string, unknown> | null> =>
  app.evaluate(async (e) => {
    const s = (e.app as unknown as { __shell: { lastFileOpen: Record<string, unknown> | null } }).__shell
    return s.lastFileOpen as never
  })

/** Launch the app the way the OS does when you double-click a bundle: the
 *  path as a plain argv entry. */
function launchWithFile(dir: string, thingPath: string): Promise<ElectronApplication> {
  return _electron.launch({
    args: [SHELL_MAIN, thingPath],
    env: {
      ...process.env,
      SHELL_USER_DATA_DIR: dir,
      SHELL_NO_WELCOME: '1', // scripted: counts start from what this put there
      SHELL_FORCE_SOFTWARE_KEYS: '1',
      SHELL_NO_RELAUNCH: '1'
    } as Record<string, string>
  })
}

/** A bundle from someone else. Built in-process — launching a whole shell
 *  just to sign a fixture would add two more Electron apps to a suite that
 *  already launches one per spec file. */
const strangerBundle = (type = 'nametag'): Promise<Uint8Array> =>
  buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), { type, program: new Uint8Array(NAMETAG) })

test('a .thing passed at launch is admitted and opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-openfile-'))
  const file = join(dir, 'gift.thing')
  try {
    // A bundle from someone else, sitting on disk like a download.
    writeFileSync(file, await strangerBundle())

    const app = await launchWithFile(dir, file)
    try {
      await ready(app)
      const outcome = await poll(() => lastFileOpen(app), (r) => r != null)
      expect(outcome!.status).toBe('valid')
      expect(outcome!.path).toBe(file)
      // It landed in the library…
      const feed = await feedOf(app)
      expect(feed.length).toBe(1)
      expect(feed[0]!.type).toBe('nametag')
      // …and the shell opens it, so the user sees what they just opened.
      // Polled, not read once: lastFileOpen is set when the bundle is
      // ADMITTED, and the mount follows it.
      await poll(
        () =>
          app.evaluate(async (e) => {
            const s = (
              e.app as unknown as { __shell: { modeState: () => { viewWcId: number | null } | null } }
            ).__shell.modeState()
            return s?.viewWcId != null
          }),
        (open) => open === true
      )
      // The mount is main's doing; the trust header is the chrome's. It has to
      // FOLLOW, or a verified letter sits under "Select a letter from the
      // feed." with no author shown -- which is how this used to behave.
      await poll(
        () =>
          app.evaluate(async (e) => {
            const wc = e.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes('shell/chrome'))
            return wc
              ? ((await wc.executeJavaScript(
                  `document.querySelector('.sh-thing-header').getAttribute('data-envelope-hash')`
                )) as string | null)
              : null
          }),
        (h) => h === feed[0]!.envelopeHash
      )
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt .thing is rejected with a reason, not silently ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-openfile-bad-'))
  const file = join(dir, 'broken.thing')
  try {
    writeFileSync(file, Buffer.from('this is not a tar at all'))
    const app = await launchWithFile(dir, file)
    try {
      await ready(app)
      const outcome = await poll(() => lastFileOpen(app), (r) => r != null)
      expect(outcome!.status).toBe('invalid')
      expect(String(outcome!.reason).length).toBeGreaterThan(0)
      expect((await feedOf(app)).length).toBe(0)
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second launch hands the file to the running shell instead of starting a rival', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-openfile-single-'))
  const file = join(dir, 'handed-over.thing')
  try {
    writeFileSync(file, await strangerBundle('memo'))

    // First instance: already running, nothing in its feed.
    const first = await _electron.launch({
      args: [SHELL_MAIN],
      env: {
        ...process.env,
        SHELL_USER_DATA_DIR: dir,
        SHELL_NO_WELCOME: '1', // scripted: counts start from what this put there
        SHELL_FORCE_SOFTWARE_KEYS: '1',
        SHELL_NO_RELAUNCH: '1'
      } as Record<string, string>
    })
    try {
      await ready(first)
      expect((await feedOf(first)).length).toBe(0)

      // Double-clicking the file launches a second copy, which must hand the
      // path over and exit rather than opening a rival library. It exits so
      // fast that Playwright may never get a session — either way, what
      // matters is that it did not stay up owning the same profile.
      const handoff = await launchWithFile(dir, file).then(
        async (app) => {
          const stillUp = await app
            .evaluate(async (e) => Boolean((e.app as unknown as { __shell?: unknown }).__shell))
            .catch(() => false)
          await app.close().catch(() => {})
          return stillUp ? 'stayed-up' : 'exited'
        },
        () => 'exited' // died before Playwright could attach: the handoff path
      )
      expect(handoff, 'the second instance must not open a rival library').toBe('exited')

      // The FIRST instance ingested it.
      const outcome = await poll(() => lastFileOpen(first), (r) => r != null)
      expect(outcome!.status).toBe('valid')
      const feed = await feedOf(first)
      expect(feed.length).toBe(1)
      expect(feed[0]!.type).toBe('memo')
    } finally {
      await first.close().catch(() => {})
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── A letter too big to hold in memory ───────────────────────────────────────
// Past a size (64 MB; lowered here so a few megabytes will do) a bundle that
// is a file is never read whole: its attachments are hashed as they are copied
// into the library. What is held, and what is refused, must be the same.

test('a big letter is admitted from its file in one pass, and the file is left alone', async () => {
  const { createHash } = await import('node:crypto')
  const { existsSync, readdirSync, statSync } = await import('node:fs')
  const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
  const film = Uint8Array.from({ length: 3 * 1024 * 1024 + 77 }, (_, i) => (i * 31 + (i >> 9)) & 0xff)
  const tar = await buildBundle(ethSigner(secp256k1.utils.randomSecretKey()), {
    type: 'nametag',
    program: new Uint8Array(NAMETAG),
    attachments: { film }
  })
  const launch = (dir: string, file: string): Promise<ElectronApplication> =>
    _electron.launch({
      args: [SHELL_MAIN, file],
      env: { ...process.env, SHELL_USER_DATA_DIR: dir, SHELL_NO_WELCOME: '1', SHELL_FORCE_SOFTWARE_KEYS: '1', SHELL_NO_RELAUNCH: '1', SHELL_NO_PHILATELY: '1', SHELL_BIG_FROM_BYTES: '100000' } as Record<string, string>
    })
  const blobs = (dir: string, store: string): string[] => (existsSync(join(dir, store, 'blobs')) ? readdirSync(join(dir, store, 'blobs')) : [])

  const dir = mkdtempSync(join(tmpdir(), 'shell-bigfile-'))
  const file = join(dir, 'film.thing')
  try {
    writeFileSync(file, tar)
    let app = await launch(dir, file)
    try {
      await ready(app)
      const outcome = await poll(() => lastFileOpen(app), (r) => r != null)
      expect(outcome!.status, String(outcome!.reason ?? '')).toBe('valid')
      expect(outcome!.attachments).toEqual(['film'])
      expect((await feedOf(app)).length).toBe(1)
      // The attachment is in the library, whole, under its hash; the bundle is in the seed store under its own.
      expect(statSync(join(dir, 'library', 'blobs', sha(film))).size).toBe(film.length)
      expect(statSync(join(dir, 'seeds', 'blobs', sha(tar))).size).toBe(tar.length)
      expect([...blobs(dir, 'library'), ...blobs(dir, 'seeds')].filter((n) => n.startsWith('.tmp-'))).toEqual([])
      // The human's file is where it was, as it was.
      expect(readFileSync(file).equals(Buffer.from(tar))).toBe(true)
    } finally {
      await app.close()
    }
    // Opened again: held already, and said so.
    app = await launch(dir, file)
    try {
      await ready(app)
      const outcome = await poll(() => lastFileOpen(app), (r) => r != null)
      expect(outcome).toMatchObject({ status: 'valid', duplicate: true })
      expect((await feedOf(app)).length).toBe(1)
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // One flipped bit in the attachment: refused, and nothing of it is kept.
  const dir2 = mkdtempSync(join(tmpdir(), 'shell-bigfile-'))
  const bad = join(dir2, 'bad.thing')
  try {
    const spoiled = Uint8Array.from(tar)
    spoiled[tar.length - 2 * 1024 * 1024]! ^= 1
    writeFileSync(bad, spoiled)
    const app = await launch(dir2, bad)
    try {
      await ready(app)
      const outcome = await poll(() => lastFileOpen(app), (r) => r != null)
      expect(outcome!.status).toBe('invalid')
      expect(String(outcome!.reason)).toMatch(/does not match its hash/)
      expect((await feedOf(app)).length).toBe(0)
      expect(blobs(dir2, 'library').filter((n) => n === sha(film) || n.startsWith('.tmp-'))).toEqual([])
      expect(blobs(dir2, 'seeds')).toEqual([])
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})
