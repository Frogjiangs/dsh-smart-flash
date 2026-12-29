import { afterTest } from './after-test.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { registerPoolSchema } from './pool-schema.cases.mjs'
export function registerPool(test) {
  const key = ['owner', 'session', 'step']
  const step = { ownerScope: key[0], sessionId: key[1], stepKey: key[2] }
  const degraded = { ok: false, code: 'QUOTA_DEGRADED' }
  const stale = { ok: false, reason: 'STALE_EPOCH' }
  const ok = { ok: true }
  const account = (cap, quotaRev = 1, cooldownUntil = 0) => ({ cap, quotaRev, cooldownUntil })

  function fixture(t, cap = 2) {
    const pool = openPoolStore(':memory:')
    afterTest(t, () => pool.close())
    assert.deepEqual(pool.bootOwner(0), { epoch: 1, revision: 1, uncertainCount: 0 })
    pool.upsertAccount('shared', account(cap), 1)
    return pool
  }

  function request(host, overrides = {}) {
    return { attemptId: 'attempt-' + host, scope: 'local', requestId: 'request-' + host,
      attemptNo: 1, accountId: 'shared', host, deadline: 10_000, ...overrides }
  }

  function hold(pool, host, overrides, now = 2) {
    const result = pool.acquireLease(request(host, overrides), now)
    assert.equal(result.ok, true)
    assert.equal(result.lease.state, 'held')
    return result.lease.leaseId
  }

  function database(t) {
    const dir = mkdtempSync(join(import.meta.dirname, '.pool-test-'))
    const path = join(dir, 'pool.sqlite'), stores = []
    afterTest(t, () => {
      for (const store of stores) store.close()
      rmSync(dir, { recursive: true, force: true })
    })
    return { path, open(options) {
      const pool = openPoolStore(path, options)
      stores.push(pool)
      return pool
    } }
  }
  registerPoolSchema(test, database)
  test('S4 physical requests share one durable pool across owners and hosts', t => {
    const { path, open } = database(t)
    const first = open()
    first.bootOwner(0)
    first.upsertAccount('shared', account(2), 1)
    const dsh = hold(first, 'DSH'), claude = hold(first, 'Claude Code')
    const full = { ok: false, reason: 'FULL', used: 2, cap: 2 }
    assert.deepEqual(first.acquireLease(request('Bridge'), 3), full)
    assert.deepEqual(first.finishLease(dsh, 1, 4), ok)
    const bridge = hold(first, 'Bridge', {}, 5)
    assert.deepEqual(first.finishLease(dsh, 1, 6), { ok: false, reason: 'ALREADY_FINISHED' })
    assert.deepEqual(first.armLease(bridge, 1, 7), ok)
    assert.deepEqual(first.armLease(claude, 1, 8), ok)
    assert.deepEqual(first.activateLease(claude, 1, 9), ok)
    assert.deepEqual(first.snapshotSlots(10), {
      revision: 9, epoch: 1, sampledAt: 10, stale: false, limit: 2, held: 1, active: 1, uncertain: 0, available: 0,
      byHost: [{ host: 'Bridge', held: 1, active: 0, uncertain: 0 }, { host: 'Claude Code', held: 0, active: 1, uncertain: 0 }],
    })
    assert.equal(first.reconcileUncertain(claude, 10), false)
    assert.deepEqual(first.heartbeatLease(claude, 1, 11), ok)
    assert.deepEqual(first.heartbeatLease(bridge, 1, 15), ok)
    assert.equal(first.sweepHeartbeats(20, 10), 0)
    assert.equal(first.sweepHeartbeats(21, 10), 1)
    assert.deepEqual(first.finishLease(claude, 1, 21), stale)
    assert.deepEqual(first.heartbeatLease(claude, 1, 21), stale)
    assert.deepEqual(first.acquireLease(request('new'), 22), full)
    assert.equal(first.snapshotSlots(22).revision, 12)
    assert.deepEqual(first.snapshotSlots(22).byHost[1], { host: 'Claude Code', held: 0, active: 0, uncertain: 1 })
    assert.equal(first.reconcileUncertain(claude, 23), true)
    assert.equal(first.reconcileUncertain(claude, 24), false)
    const active = hold(first, 'DSH', { attemptId: 'retry', attemptNo: 2 }, 25)
    assert.deepEqual(first.armLease(active, 1, 26), ok)
    assert.deepEqual(first.activateLease(active, 1, 27), ok)
    first.upsertAccount('shared', account(3, 2), 28)
    const held = hold(first, 'new', {}, 29)
    assert.equal(first.markStepPaid(...key, 30, 'original'), true)
    assert.equal(first.markStepPaid(...key, 30, 'original'), false)
    const next = open()
    assert.throws(() => next.acquireLease(request('new'), 30), /STALE_EPOCH/)
    assert.equal(next.bootOwner(30).code, 'OWNER_LOCKED')
    assert.equal(first.getSnapshot(30).epoch, 1)
    first.close()
    assert.deepEqual(next.bootOwner(31, [{ ...step, stepKey: 'log' }]), { epoch: 2, revision: 20, uncertainCount: 2 })
    assert.deepEqual(next.finishLease(active, 1, 32), stale)
    assert.deepEqual(next.finishLease(bridge, 2, 32), stale)
    assert.deepEqual(next.armLease(held, 1, 32), stale)
    assert.equal(next.snapshotSlots(32).available, 1)
    hold(next, 'Codex', {}, 33)
    assert.deepEqual(next.acquireLease(request('extra'), 34), { ok: false, reason: 'FULL', used: 3, cap: 3 })
    assert.equal(next.hasPaidStep(...key), true)
    assert.equal(next.hasPaidStep('other', 'session', 'step'), false)
    assert.equal(next.revokePaidStepNotTaken(...key, 'original', 35), true)
    assert.equal(next.revokePaidStepNotTaken(...key, 'original', 36), false)
    const last = open()
    assert.equal(last.bootOwner(38, [], { force: true }).uncertainCount, 2)
    assert.throws(() => next.acquireLease(request('fenced'), 39), /STALE_EPOCH/)
    assert.equal(last.hasPaidStep(...key), false)
    assert.equal(last.hasPaidStep('owner', 'session', 'log'), true)
    assert.equal(last.reconcileUncertain(bridge, 40), true)
    assert.equal(last.snapshotSlots(40).available, 2)
    const reader = new DatabaseSync(path, { readOnly: true })
    try { assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal') }
    finally { reader.close() }
  })

  test('duplicate attempts reuse rows, deadlines retire holds, and old quota updates are ignored', t => {
    const pool = fixture(t, 1)
    const first = pool.acquireLease(request('DSH'), 2)
    const dup = request('DSH', { attemptId: 'regenerated' })
    assert.deepEqual(pool.acquireLease(dup, 3), first)
    const { leaseId } = first.lease
    assert.deepEqual(pool.activateLease(leaseId, 1, 4), { ok: false, reason: 'INVALID_STATE' })
    assert.deepEqual(pool.armLease(leaseId, 1, 5), ok)
    assert.deepEqual(pool.armLease(leaseId, 1, 6), { ok: false, reason: 'INVALID_STATE' })
    assert.deepEqual(pool.activateLease(leaseId, 1, 7), ok)
    assert.deepEqual(pool.acquireLease(dup, 8).lease, { ...first.lease, state: 'active', heartbeatAt: 7 })
    assert.equal(pool.snapshotSlots(8).revision, 5)
    pool.finishLease(leaseId, 1, 9)
    assert.throws(() => pool.acquireLease(dup, 10), /attemptNo/)
    const p2 = fixture(t, 2)
    const held = hold(p2, 'Bridge', { deadline: 8 }), armed = hold(p2, 'Claude Code', { deadline: 8 })
    p2.armLease(armed, 1, 4)
    assert.deepEqual(p2.armLease(held, 1, 8), { ok: false, reason: 'EXPIRED' })
    assert.equal(p2.sweepHeartbeats(8, 100), 1)
    assert.equal(p2.snapshotSlots(8).available, 1)
    const other = request('Gateway', { accountId: 'other' })
    assert.deepEqual(p2.acquireLease(other, 9), { ok: false, reason: 'UNKNOWN_ACCOUNT', used: 0, cap: 0 })
    p2.upsertAccount('other', account(3, 2, 12), 9)
    assert.equal(p2.upsertAccount('other', account(6, 1), 10), false)
    assert.deepEqual(p2.acquireLease(other, 11), { ok: false, reason: 'COOLDOWN', used: 0, cap: 3 })
    assert.equal(p2.acquireLease(other, 12).ok, true)
  })

  test('P0-01 a late notTaken cannot clear a later paid attempt or reuse a retired ID', t => {
    const pool = fixture(t)
    const a = hold(pool, 'DSH'), other = hold(pool, 'Bridge')
    assert.deepEqual(pool.armLease(a, 1, 11, step), ok)
    assert.deepEqual(pool.armLease(other, 1, 11, step), { ok: false, reason: 'ALREADY_PAID' })
    assert.deepEqual(pool.activateLease(other, 1, 11), { ok: false, reason: 'INVALID_STATE' })
    assert.equal(pool.snapshotSlots(11).revision, 5)
    assert.equal(pool.getPaidStep(...key).markId, a)
    assert.deepEqual(pool.finishLease(a, 1, 12), ok)
    assert.equal(pool.unmarkPaidStep(...key, a, 13), true)
    assert.equal(pool.markStepPaid(...key, 14, a), false)
    const b = hold(pool, 'DSH', { attemptNo: 2, attemptId: 'B' }, 20)
    assert.deepEqual(pool.armLease(b, 1, 21, step), ok)
    assert.deepEqual(pool.activateLease(b, 1, 22), ok)
    const revision = pool.getSnapshot(22).revision
    assert.equal(pool.unmarkPaidStep(...key, a, 23), false)
    assert.equal(pool.revokePaidStepNotTaken(...key, 23), false)
    assert.equal(pool.reconcilePaidStep(...key, 23), false)
    assert.equal(pool.getSnapshot(23).revision, revision)
    assert.equal(pool.getSnapshot(23).active, 1)
    assert.equal(pool.hasPaidStep(...key), true)
    assert.equal(pool.getPaidStep(...key).markId, b)
  })

  test('P0-01 JSONL IDs survive boot, retired IDs stay retired, legacy marks need reconciliation', t => {
    const pool = fixture(t)
    const records = [{ ...step, markId: 'A' }, { ...step, stepKey: 'legacy' }]
    pool.bootOwner(1, records.map(x => JSON.stringify(x)).join('\n').split('\n').map(line => JSON.parse(line)))
    assert.equal(pool.unmarkPaidStep(...key, 'A', 2), true)
    pool.bootOwner(3, records)
    assert.equal(pool.hasPaidStep(...key), false)
    const legacy = ['owner', 'session', 'legacy']
    assert.equal(pool.unmarkPaidStep(...legacy, 'A', 4), false)
    assert.equal(pool.hasPaidStep(...legacy), true)
    assert.equal(pool.reconcilePaidStep(...legacy, 5), true)
    assert.equal(pool.markStepPaid(...legacy, 6), true)
    assert.ok(pool.getPaidStep(...legacy).markId)
  })

  test('P1-03 stale readings cannot clear a downgrade or let a held request pay', t => {
    const pool = fixture(t)
    const id = hold(pool, 'DSH')
    const reading = { cap: 0, quotaRevision: 2, sampledAt: 3, cooldownUntil: 120 }
    const put = changes => pool.upsertAccountQuota('shared', { ...reading, ...changes }, 4)
    assert.equal(put({}), true)
    const revision = pool.getSnapshot(4).revision
    assert.equal(put({}), true)
    for (const changes of [{ quotaRevision: 1, sampledAt: 5 }, { sampledAt: 2 }, {}]) {
      assert.equal(put({ ...changes, cap: 2, cooldownUntil: 0 }), false)
    }
    assert.equal(pool.getSnapshot(4).revision, revision)
    assert.equal(pool.getAccount('shared').cooldownUntil, 120)
    assert.equal(pool.getSnapshot(4).limit, 0)
    assert.deepEqual(pool.armLease(id, 1, 4, step), degraded)
    assert.equal(pool.getSnapshot(5).held, 0)
    assert.equal(pool.activateLease(id, 1, 5).ok, false)
    assert.equal(pool.hasPaidStep(...key), false)
    assert.equal(put({ sampledAt: 6, cap: 2, cooldownUntil: 0 }), true)
    const a = hold(pool, 'A', {}, 7), b = hold(pool, 'B', {}, 7)
    pool.armLease(a, 1, 7)
    pool.activateLease(a, 1, 7)
    pool.upsertAccount('shared', account(2, 3, 20), 8)
    assert.deepEqual(pool.armLease(b, 1, 9, step), degraded)
    assert.equal(pool.getSnapshot(9).active, 1)
    assert.equal(pool.getSnapshot(20).available, 1)
  })

  test('P1-04 finish commits atomically, rejects duplicate usage and persists cooldown', t => {
    const { open } = database(t)
    let pool = open()
    pool.bootOwner(0)
    pool.upsertAccount('shared', account(1), 1)
    const id = hold(pool, 'DSH')
    pool.armLease(id, 1, 3)
    pool.activateLease(id, 1, 4)
    const before = pool.getSnapshot(5)
    const receipt = { leaseId: id, epoch: 1, now: 6, outcome: '429',
      usage: { input: 12, output: 3, cacheRead: 4, costUnits: 2 },
      cooldownUntil: 120, quotaRevision: 2, sampledAt: 6, windowsJson: '[{"reset":120}]' }
    assert.throws(() => pool.finishLease({ ...receipt, cap: -1 }), /cap/)
    assert.deepEqual(pool.getSnapshot(5), before)
    assert.equal(pool.getUsageTotals().count, 0)
    assert.deepEqual(pool.finishLease(receipt), ok)
    assert.equal(pool.acquireLease(request('next'), 7).reason, 'COOLDOWN')
    assert.equal(pool.finishLease(receipt).reason, 'ALREADY_FINISHED')
    assert.equal(pool.getSnapshot(7).revision, before.revision + 1)
    pool.close()
    pool = open()
    pool.bootOwner(8)
    assert.equal(pool.getAccount('shared').windowsJson, receipt.windowsJson)
    assert.equal(pool.getAccount('shared').quotaRev, 2)
    assert.equal(pool.getSnapshot(119).available, 0)
    assert.equal(pool.getSnapshot(120).available, 1)
    assert.deepEqual(pool.getUsageTotals('shared'), { count: 1, input: 12, output: 3,
      cacheRead: 4, cacheWrite: 0, costUnits: 2 })
  })

  test('P1-04 account, endpoint and global headroom agree at acquire, snapshot and arm', t => {
    const pool = openPoolStore(':memory:', { globalCap: 2, endpointCaps: { e: 1 } })
    afterTest(t, () => pool.close())
    pool.bootOwner(0)
    for (const id of ['shared', 'B', 'C']) {
      pool.upsertAccount(id, { ...account(2), endpointId: id === 'C' ? 'other' : 'e' }, 1)
    }
    assert.equal(pool.getSnapshot(2).limit, 2)
    const a = hold(pool, 'A')
    assert.equal(pool.acquireLease(request('B', { accountId: 'B' }), 3).reason, 'FULL')
    assert.equal(pool.getSnapshot(3).available, 1)
    const c = hold(pool, 'C', { accountId: 'C' }, 4)
    assert.equal(pool.getSnapshot(4).available, 0)
    assert.equal(pool.acquireLease(request('D', { accountId: 'C' }), 4).reason, 'FULL')
    pool.setPoolLimits({ globalCap: 1 }, 5)
    assert.deepEqual(pool.armLease(c, 1, 6, step), degraded)
    pool.setPoolLimits({ globalCap: null, endpointCaps: { e: 0 } }, 7)
    assert.deepEqual(pool.armLease(a, 1, 8, step), degraded)
    assert.equal(pool.hasPaidStep(...key), false)
    assert.equal(pool.getSnapshot(9).available, 2)
    assert.equal(pool.getSnapshot(9).held, 0)
  })

  test('P2-01 duplicate and late heartbeats never move time or revision backwards', t => {
    const pool = fixture(t)
    const id = hold(pool, 'DSH', { deadline: 1000 })
    pool.armLease(id, 1, 3)
    pool.activateLease(id, 1, 4)
    assert.deepEqual(pool.heartbeatLease(id, 1, 100), ok)
    const revision = pool.getSnapshot(100).revision
    for (const at of [100, 80]) assert.deepEqual(pool.heartbeatLease(id, 1, at), ok)
    assert.equal(pool.getSnapshot(105).revision, revision)
    assert.equal(pool.sweepHeartbeats(105, 20), 0)
    assert.equal(pool.sweepHeartbeats(120, 20), 1)
  })

  test('P1-05 another process cannot steal a live epoch, a dead PID permits recovery', async t => {
    const { path, open } = database(t)
    const pool = open()
    const children = [1, 2].map(() => spawn(process.execPath, ['--input-type=module', '-e', `
      import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
      const other = openPoolStore(process.argv[1])
      // Busy only says that the other one is writing right now. Who gets it shows with the next look.
      const boot = () => { try { process.send(other.bootOwner(1)) } catch (e) { if (e.code !== 'SQLITE_BUSY') throw e; setTimeout(boot, 5) } }
      process.on('message', msg => msg === 'boot' ? boot() : process.exit(0))
      process.send('ready')
    `, path], { cwd: import.meta.dirname, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true }))
    const done = children.map(child => once(child, 'exit'))
    const read = () => Promise.all(children.map((child, i) => Promise.race([once(child, 'message'), done[i]])))
    try {
      assert.deepEqual((await read()).map(([msg]) => msg), ['ready', 'ready'])
      const replies = read()
      for (const child of children) child.send('boot')
      assert.deepEqual((await replies).map(([r]) => r.epoch ?? r.code).sort(), [1, 'OWNER_LOCKED'])
      assert.equal(pool.bootOwner(2).code, 'OWNER_LOCKED')
      assert.equal(pool.getSnapshot(2).epoch, 1)
    } finally {
      for (const child of children) if (child.connected) child.send('exit')
      await Promise.all(done)
    }
    assert.equal(existsSync(path + '.lock'), true)
    assert.equal(pool.bootOwner(3).epoch, 2)
    const closeStart = performance.now()
    pool.close()
    assert.ok(performance.now() - closeStart < 2000) // It never waits. A wait of its own would take seconds.
    assert.equal(existsSync(path + '.lock'), false)
    assert.equal(open().bootOwner(4).epoch, 3)
  })

  test('P1-05 SQLite contention admits bounded retry and shutdown cancels pending work', async t => {
    const { path, open } = database(t)
    const slow = open({ busyTimeoutMs: 5000 })
    assert.ok(slow.busyTimeoutMs <= 250)
    slow.close()
    const pool = open({ busyTimeoutMs: 20 }), now = Date.now, at = now()
    pool.bootOwner(0)
    const writer = new DatabaseSync(path)
    // SQLite sleeps in this thread, and on a busy Mac far longer than asked. That must not use up the time for the next try.
    Date.now = () => at
    try {
      writer.exec('BEGIN IMMEDIATE')
      const write = () => pool.upsertAccount('shared', account(1), 1)
      let tries = 0
      assert.equal(await pool.retryOnBusy(() => { if (++tries === 3) writer.exec('ROLLBACK'); return write() }), true)
      writer.exec('BEGIN IMMEDIATE')
      const start = performance.now()
      const pending = pool.retryOnBusy(write)
      const closeStart = performance.now()
      pool.close()
      const closeMs = performance.now() - closeStart
      await assert.rejects(pending, { code: 'POOL_CLOSED' })
      const totalMs = performance.now() - start
      t.diagnostic?.(`Contended retry+close: ${totalMs.toFixed(1)} ms (close: ${closeMs.toFixed(1)} ms)`)
      assert.ok(closeMs < 2000 && totalMs < 4000)
      assert.equal(existsSync(path + '.lock'), false)
    } finally { Date.now = now; writer.close() }
    assert.equal(open().bootOwner(2).epoch, 2)
  })

  test('a ledger that was free again before the machine woke up is written after all', async t => {
    const { path, open } = database(t), pool = open({ busyTimeoutMs: 0 }), writer = new DatabaseSync(path), now = Date.now
    const write = () => pool.retryOnBusy(() => pool.upsertAccount('shared', account(1), 1))
    pool.bootOwner(0)
    try {
      writer.exec('BEGIN IMMEDIATE')
      const retried = write()
      writer.exec('ROLLBACK')
      Date.now = () => now() + 60_000
      assert.equal(await retried, true)
      // Still held, it gives up as before.
      writer.exec('BEGIN IMMEDIATE')
      const late = write()
      Date.now = () => now() + 120_000
      await assert.rejects(late, { code: 'SQLITE_BUSY' })
    } finally { Date.now = now; writer.close() }
  })

  test('old schemas retain cooldown, epoch and legacy marks across migration', t => {
    const { path, open } = database(t)
    const old = new DatabaseSync(path)
    try {
      old.exec(`CREATE TABLE pool_meta(id INTEGER PRIMARY KEY,epoch INTEGER,revision INTEGER,updated_at INTEGER);
        INSERT INTO pool_meta VALUES(1,4,10,2);
        CREATE TABLE accounts(account_id TEXT PRIMARY KEY,cap INTEGER,cooldown_until INTEGER,quota_rev INTEGER,updated_at INTEGER);
        INSERT INTO accounts VALUES('shared',1,120,3,5);
        CREATE TABLE step_marks(owner_scope TEXT,session_id TEXT,step_key TEXT,state TEXT,updated_at INTEGER,
          PRIMARY KEY(owner_scope,session_id,step_key));
        INSERT INTO step_marks VALUES('owner','session','step','paid',1)`)
    } finally { old.close() }
    const pool = open()
    assert.equal(pool.bootOwner(6).epoch, 5)
    assert.equal(pool.upsertAccountQuota('shared', { ...account(1, 3), sampledAt: 4 }, 7), false)
    assert.equal(pool.getSnapshot(8).available, 0)
    assert.equal(pool.unmarkPaidStep(...key, 'A'), false)
    assert.equal(pool.reconcilePaidStep(...key, 9), true)
  })

  test('an owner displaced by an explicit takeover must reacquire the file lock on reboot', t => {
    const { open } = database(t)
    const first = open(), second = open()
    assert.equal(first.bootOwner(1).epoch, 1)
    assert.equal(second.bootOwner(2, [], { force: true }).epoch, 2)
    assert.equal(first.bootOwner(3).code, 'OWNER_LOCKED')
    assert.equal(second.getSnapshot(4).epoch, 2)
    assert.throws(() => first.upsertAccount('shared', account(1), 4), /STALE_EPOCH/)
    second.close()
    assert.equal(first.bootOwner(5).epoch, 3)
    assert.equal(open().bootOwner(6).code, 'OWNER_LOCKED')
  })

  test('a mismatched paid mark rolls back the entire arm and leaves the hold available for retry', t => {
    const pool = fixture(t)
    const id = hold(pool, 'DSH')
    const before = pool.getSnapshot(2)
    assert.throws(() => pool.armLease(id, 1, 3, { ...step, markId: 'another' }), /markId/)
    assert.deepEqual(pool.getSnapshot(2), before)
    assert.equal(pool.getPaidStep(...key), undefined)
    assert.deepEqual(pool.armLease(id, 1, 4, { ...step, markId: id }), ok)
    assert.equal(pool.getPaidStep(...key).markId, id)
  })

  test('ambiguous replay requires explicit reconciliation and cannot resurrect either retired mark', t => {
    const pool = fixture(t)
    const records = ['a', 'b'].map(markId => ({ ...step, markId }))
    pool.bootOwner(2, records)
    assert.equal(pool.getPaidStep(...key).markId, null)
    for (const id of ['a', 'b']) assert.equal(pool.unmarkPaidStep(...key, id, 3), false)
    assert.equal(pool.reconcilePaidStep(...key, 4), true)
    pool.bootOwner(5, records)
    assert.equal(pool.hasPaidStep(...key), false)
  })

  test('no request, start or status reads through the finished requests', t => {
    const { path, open } = database(t), { prepare } = DatabaseSync.prototype, seen = new Set()
    DatabaseSync.prototype.prepare = function (sql) {
      if (/\bleases\b/.test(sql) && !sql.startsWith('PRAGMA')) seen.add(sql)
      return prepare.call(this, sql)
    }
    afterTest(t, () => { DatabaseSync.prototype.prepare = prepare })
    const pool = open()
    pool.bootOwner(0)
    pool.upsertAccount('shared', account(2), 1)
    const id = hold(pool, 'gateway')
    assert.deepEqual(pool.armLease(id, 1, 3), ok)
    assert.deepEqual(pool.activateLease(id, 1, 4), ok)
    assert.deepEqual(pool.finishLease(id, 1, 5, { outcome: 'ok' }), ok)
    pool.sweepHeartbeats(6, 10)
    pool.expireUncertain('gateway', 7)
    pool.snapshotSlots(8)
    assert.ok(seen.size > 8)
    const db = new DatabaseSync(path)
    try {
      const slow = [...seen].filter(sql => prepare.call(db, 'EXPLAIN QUERY PLAN ' + sql).all()
        .some(({ detail }) => /^SCAN leases(?! USING (COVERING )?INDEX (occupied|pending)$)|^SEARCH leases$/.test(detail)))
      assert.deepEqual(slow, [])
    } finally { db.close() }
  })

  test('a pool from before cleanup gains an index for old completions without losing its receipts', t => {
    const { path, open } = database(t), first = open()
    first.bootOwner(0)
    first.upsertAccount('shared', account(1), 1)
    first.finishLease(hold(first, 'gateway'), 1, 5, { outcome: 'ok' })
    first.close()
    const db = new DatabaseSync(path)
    try {
      db.exec('DROP INDEX IF EXISTS finished_age')
      const next = open()
      next.bootOwner(6)
      assert.equal(next.getUsageTotals().count, 1)
      // Read the schema changed by the other connection before asking this one for the query plan.
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='finished_age'").get())
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT lease_id FROM leases WHERE state='finished'
        AND heartbeat_at<? ORDER BY heartbeat_at LIMIT ?`).all(5, 10)
      assert.ok(plan.some(row => row.detail.includes('USING INDEX finished_age')))
    } finally { db.close() }
  })

  test('old finished requests go a few at a time, and nothing unsettled ever does', t => {
    const day = 86_400_000, now = 100 * day
    const { path, open } = database(t), pool = open()
    pool.bootOwner(0)
    pool.upsertAccount('shared', account(9), 1)
    pool.markStepPaid(...key, 1, 'mark')
    const settled = hold(pool, 'settled')
    assert.deepEqual(pool.finishLease(settled, 1, 5, { outcome: 'ok', usage: { input: 1 } }), ok)
    const db = new DatabaseSync(path)
    try {
      const copy = db.prepare(`INSERT INTO leases SELECT ?, ?, scope, ?, attempt_no, account_id, host, epoch, ?, deadline, ?, created_at, quota_rev
        FROM leases WHERE lease_id=?`)
      const receipt = db.prepare(`INSERT INTO lease_settlements SELECT ?, account_id, outcome, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_units, usage_json, settled_at FROM lease_settlements WHERE lease_id=?`)
      const add = (id, state, at) => copy.run(id, id, id, state, at, settled)
      db.exec('BEGIN')
      // More unsettled requests than one batch takes, all of them older than anything that may go.
      for (let i = 0; i < 60; i++) add('open' + i, ['uncertain', 'active', 'armed', 'held'][i % 4], 1)
      for (let i = 0; i < 200; i++) { add('old' + i, 'finished', now - 7 * day - 1); receipt.run('old' + i, settled) }
      for (let i = 0; i < 60; i++) { add('new' + i, 'finished', now - 7 * day + 1); receipt.run('new' + i, settled) }
      db.exec('COMMIT')
      const count = where => db.prepare('SELECT count(*) AS n FROM leases WHERE ' + where).get().n
      const revision = () => pool.snapshotSlots(now).revision
      let left = count("state='finished'"), batches = 0
      for (let gone; (gone = pool.pruneFinished(now)); batches++) {
        assert.ok(gone <= 20, 'one batch took ' + gone)
        assert.equal(count("state='finished'"), left -= gone)
      }
      assert.ok(batches >= 4)
      assert.equal(count("state='finished' AND lease_id LIKE 'new%'"), 60)
      assert.equal(count("state='finished'"), 60)
      assert.equal(count("state!='finished'"), 60)
      assert.equal(pool.getUsageTotals().count, 60)
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      assert.equal(pool.getPaidStep(...key).markId, 'mark')
      const before = revision()
      assert.equal(pool.pruneFinished(now), 0)
      assert.equal(revision(), before)
    } finally { db.close() }
  })
}
