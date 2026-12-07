import { describe, expect, it } from 'vitest'
import { folderPath, rollUpFolderCounts, type FolderRow } from '../../src/shell/chrome/organizer-rows'

// A folder in the feed shows what it holds counting the folders inside it.
// The library counts what sits directly in each; this sums up the tree.

const f = (id: number, parentId: number | null, name = `f${id}`): FolderRow => ({ id, parentId, name, createdAt: 0 })

describe('rollUpFolderCounts', () => {
  const folders = [f(1, null, 'news'), f(2, 1, 'cbc'), f(3, 2, 'sport'), f(4, null, 'other')]

  it('adds each folder into every folder above it, and into the total', () => {
    const c = rollUpFolderCounts(folders, [
      { folderId: null, total: 10, unread: 1 },
      { folderId: 1, total: 2, unread: 2 },
      { folderId: 2, total: 5, unread: 3 },
      { folderId: 3, total: 7, unread: 0 }
    ])
    expect(c.get(3)).toEqual({ total: 7, unread: 0 })
    expect(c.get(2)).toEqual({ total: 12, unread: 3 })
    expect(c.get(1)).toEqual({ total: 14, unread: 5 })
    expect(c.get(4), 'an empty folder is still counted, as empty').toEqual({ total: 0, unread: 0 })
    expect(c.get(null), 'everything').toEqual({ total: 24, unread: 6 })
  })

  it('counts letters of a folder that is gone, or whose parent is, without losing them', () => {
    const c = rollUpFolderCounts([f(2, 99, 'orphan')], [
      { folderId: 2, total: 3, unread: 1 },
      { folderId: 50, total: 4, unread: 4 }
    ])
    expect(c.get(2)).toEqual({ total: 3, unread: 1 })
    expect(c.get(null)).toEqual({ total: 7, unread: 5 })
  })

  it('does not hang on a loop, and still counts what is in it once', () => {
    const c = rollUpFolderCounts([f(1, 2), f(2, 1)], [{ folderId: 1, total: 1, unread: 1 }])
    expect(c.get(null)).toEqual({ total: 1, unread: 1 })
    expect(c.get(1)!.total).toBe(1)
  })
})

describe('folderPath', () => {
  const folders = [f(1, null, 'news'), f(2, 1, 'cbc'), f(3, 2, 'sport')]
  it('lists the folders from the top down', () => {
    expect(folderPath(folders, 3).map((x) => x.name)).toEqual(['news', 'cbc', 'sport'])
    expect(folderPath(folders, 1).map((x) => x.name)).toEqual(['news'])
  })
  it('is empty at the top and for a folder that does not exist', () => {
    expect(folderPath(folders, null)).toEqual([])
    expect(folderPath(folders, 42)).toEqual([])
  })
})
