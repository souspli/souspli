import { describe, expect, it } from 'vitest'
import * as perf from '../../src/shell/perf.js'

describe('the performance log', () => {
  it('times a call by its name, and what held the main process apart from what waited', async () => {
    const busy = perf.timed('test:busy', () => {
      const until = Date.now() + 30
      while (Date.now() < until) {
        /* holding the thread, as a slow synchronous handler does */
      }
      return 1
    })
    const waits = perf.timed('test:waits', () => new Promise<number>((r) => setTimeout(() => r(2), 40)))
    expect(busy()).toBe(1)
    expect(await waits()).toBe(2)
    perf.mark('a stage')
    perf.setCounts({ letters: 3 })
    await perf.span('some work', async () => 7, (n) => `${n} things`)
    const text = perf.report()
    const row = (name: string): number[] => text.split('\n').find((l) => l.includes(name))!.trim().split(/\s+/).slice(1).map(Number)
    const [n, total, , blocked] = row('test:busy')
    expect(n).toBe(1)
    expect(total).toBeGreaterThanOrEqual(30)
    expect(blocked).toBeGreaterThanOrEqual(30)
    const [, waited, , held] = row('test:waits')
    expect(waited).toBeGreaterThanOrEqual(35)
    expect(held).toBeLessThan(20)
    expect(text).toMatch(/a stage/)
    expect(text).toMatch(/3 {2}letters/)
    expect(text).toMatch(/some work {2}\(7 things\)/)
  })

  it('passes a failure through, and still counts the call', () => {
    const fails = perf.timed('test:fails', (): number => {
      throw new Error('no')
    })
    expect(() => fails()).toThrow('no')
    expect(perf.report()).toMatch(/test:fails\s+1 /)
  })
})

describe('what a stall was doing', () => {
  // (root) → startApp (the app) → load (a library) → compile (the engine);
  //        → (idle)
  const frame = (functionName: string, url = ''): { functionName: string; url: string } => ({ functionName, url })
  const profile: perf.CpuProfile = {
    startTime: 5_000_000,
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 5] },
      { id: 2, callFrame: frame('loadWebTorrent', 'file:///opt/app/out/main/shell/main.js'), children: [3] },
      { id: 3, callFrame: frame('load', 'file:///opt/app/node_modules/.pnpm/webtorrent@3.0.21/node_modules/webtorrent/index.js'), children: [4] },
      { id: 4, callFrame: frame('compileSourceTextModule', 'node:internal/modules/esm/utils') },
      { id: 5, callFrame: frame('(idle)') }
    ],
    // One sample every 10 ms: idle to 100 ms, the library to 300 ms, the app's own function to 340 ms, idle after.
    samples: [...Array(10).fill(5), ...Array(20).fill(4), ...Array(4).fill(2), ...Array(10).fill(5)],
    timeDeltas: Array(44).fill(10_000)
  }

  it('charges a stall to the app’s function and the library it was in, heaviest first', () => {
    // The profile began when the stall clock read 1000; the stall is 1105–1340 on that clock.
    const blame = perf.attribute(profile, 1000, [[1105, 235]])
    expect(blame.get(1105)).toEqual(['  200 ms  loadWebTorrent › webtorrent', '   40 ms  loadWebTorrent'])
  })

  it('says when the time was not in JavaScript at all, and nothing for a stall it did not see', () => {
    const blame = perf.attribute(profile, 1000, [[1000, 95], [9000, 200]])
    expect(blame.get(1000)).toEqual(['   90 ms  outside JavaScript: Electron itself'])
    expect(blame.has(9000)).toBe(false)
    expect(perf.attribute({ ...profile, samples: undefined }, 1000, [[1100, 240]]).size).toBe(0)
  })

  it('names a package by its own name on Windows paths and under a scope', () => {
    const win: perf.CpuProfile = {
      startTime: 0,
      nodes: [
        { id: 1, callFrame: frame('(root)'), children: [2] },
        { id: 2, callFrame: frame('makeCert', 'file:///C:/Users/x/app/out/main/shell/main.js'), children: [3] },
        { id: 3, callFrame: frame('sign', 'file:///C:/Users/x/app/node_modules/@peculiar/x509/build/x509.cjs.js') }
      ],
      samples: [3, 3, 1],
      timeDeltas: [10_000, 10_000, 10_000]
    }
    expect(perf.attribute(win, 0, [[0, 25]]).get(0)).toEqual(['   20 ms  makeCert › @peculiar/x509'])
  })
})
