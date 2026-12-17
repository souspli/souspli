import { createRequire } from 'node:module'
import type { SqlDb } from '../../src/shell/library/storage.js'

// Node's own SQLite behind the library's interface. better-sqlite3 is built for
// Electron and does not load here.

interface NodeSqlite {
  prepare(sql: string): ReturnType<SqlDb['prepare']>
  exec(sql: string): void
  close(): void
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => NodeSqlite }

export function openNodeSqlite(path: string): SqlDb {
  const db = new DatabaseSync(path)
  let depth = 0
  return {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => db.exec(sql),
    pragma: (source) => db.prepare(`PRAGMA ${source}`).all(),
    transaction: (fn) => () => {
      const [begin, commit, undo] = depth === 0 ? ['BEGIN', 'COMMIT', 'ROLLBACK'] : ['SAVEPOINT s', 'RELEASE s', 'ROLLBACK TO s; RELEASE s']
      db.exec(begin!)
      depth++
      try {
        fn()
        db.exec(commit!)
      } catch (e) {
        db.exec(undo!)
        throw e
      } finally {
        depth--
      }
    },
    close: () => db.close()
  }
}
