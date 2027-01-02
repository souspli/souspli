import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, launchShell } from './helpers.js'

// ── What a quit leaves behind (DIAGNOSTIC) ───────────────────────────────────
// An app told to quit has, rarely and only in CI, stayed. Every quit writes
// its steps to the exit log as it takes them, so that the next one that stays
// says where. This holds that an ordinary quit writes the whole account, in
// order, and that the account names nothing.

test('a quit records each step it takes, and what it held when asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-quittrace-'))
  const log = join(dir, 'exits.jsonl')
  try {
    const shell = await launchShell({ extraEnv: { SHELL_EXIT_LOG: log, SHELL_USER_DATA_DIR: join(dir, 'profile') } })
    await shell.app.close()
    const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    // This log is this test's alone, so every step in it is this app's. (Not
    // matched by process id: on Windows the id the harness has for the app is
    // not the one the app has for itself.)
    const steps = lines.filter((l) => typeof l.quit === 'string')
    expect(new Set(steps.map((l) => l.pid)).size).toBe(1)
    const names = steps.map((l) => l.quit as string)
    // In the order they happen; the two that finish on their own time may land anywhere after being asked.
    const order = ['before-quit', 'perf-written', 'drafts-flushed', 'torrents-stop-asked', 'relays-stopped', 'before-quit-done', 'window-close', 'window-closed', 'will-quit']
    expect(names.filter((n) => order.includes(n))).toEqual(order)
    // The last two arrive in either order, after everything above.
    expect(names.indexOf('quit')).toBeGreaterThan(names.indexOf('will-quit'))
    expect(names.indexOf('exit')).toBeGreaterThan(names.indexOf('will-quit'))
    const first = steps[0]!
    expect(first.quit).toBe('before-quit')
    expect(first.ms as number).toBeLessThan(50)
    expect(first.windows).toBe(1)
    expect(first.torrents).toMatchObject({ closed: false, seeds: 0, downloads: 0 })
    expect(typeof first.handles).toBe('object')
    expect((first.pages as string[]).length).toBeGreaterThan(0)
    // It went promptly, so nothing had to say it was still here.
    expect(names).not.toContain('still-here')
    // Counts and kinds only: no path, no hash, no key.
    const text = steps.map((l) => JSON.stringify(l)).join('\n')
    expect(text).not.toMatch(/[0-9a-f]{40}/)
    expect(text).not.toContain(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
