import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TorrentService } from '../../src/shell/torrent/index.js'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the downloads folder', () => {
  it('loses the empty folders finished downloads left, and nothing else', async () => {
    dir = mkdtempSync(join(tmpdir(), 'downloads-'))
    for (const name of ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)]) mkdirSync(join(dir, name))
    writeFileSync(join(dir, 'c'.repeat(40), 'partial.thing'), 'half of something') // somebody's partial data
    writeFileSync(join(dir, 'a-file'), 'not a folder')
    const service = new TorrentService()
    service.setDownloadRoot(dir)
    // 'd…' is empty, but a download still wanted is about to use it.
    expect(await service.sweepDownloadRoot(new Set(['d'.repeat(40)]))).toBe(2)
    expect(readdirSync(dir).sort()).toEqual(['a-file', 'c'.repeat(40), 'd'.repeat(40)])
    expect(readdirSync(join(dir, 'c'.repeat(40)))).toEqual(['partial.thing'])
  })

  it('is nothing to sweep before there is one', async () => {
    dir = mkdtempSync(join(tmpdir(), 'downloads-'))
    const service = new TorrentService()
    expect(await service.sweepDownloadRoot(new Set())).toBe(0)
    service.setDownloadRoot(join(dir, 'not-made-yet'))
    expect(await service.sweepDownloadRoot(new Set())).toBe(0)
  })
})
