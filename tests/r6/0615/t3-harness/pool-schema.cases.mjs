import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { ensureSchema } from '../../../../subscription/harness/pool-schema.mjs'

export function registerPoolSchema(test, database) {
  for (const populated of [false, true]) {
    test('future pool schema stays untouched, ' + (populated ? 'even with current tables' : 'even when empty'), t => {
      const { path, open } = database(t)
      if (populated) {
        const pool = open()
        pool.bootOwner(1)
        pool.upsertAccount('kept', { cap: 3, quotaRev: 8, cooldownUntil: 99 }, 2)
        pool.close()
      }
      const db = new DatabaseSync(path)
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
        db.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=99')
      } finally { db.close() }
      // Includes the header (version and journal mode), schema, indexes and all rows.
      const before = readFileSync(path)
      assert.throws(() => open(), /STORE_ERROR/)
      assert.deepEqual(readFileSync(path), before)
    })
  }

  test('a newer version committed before the migration lock prevents all DDL', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const exec = db.exec.bind(db)
      db.exec = sql => {
        if (sql === 'BEGIN IMMEDIATE') exec('PRAGMA user_version=99')
        exec(sql)
      }
      assert.throws(() => ensureSchema(db, true), /STORE_ERROR/)
      assert.equal(db.isTransaction, false)
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 99)
      assert.deepEqual(db.prepare('SELECT name FROM sqlite_master').all(), [])
    } finally { db.close() }
  })
}
