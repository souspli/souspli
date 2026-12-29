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
