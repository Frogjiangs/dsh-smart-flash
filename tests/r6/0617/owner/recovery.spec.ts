import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vitest'
import { createGatewayLeases } from '../../../../subscription/gateway-leases.ts'
import type { GatewayBinding, GatewayRoutes } from '../../../../subscription/gateway-routes.ts'
import type { GatewayTurn } from '../../../../subscription/harness/gateway-server.mjs'
import { openPoolStore, type PoolStore } from '../../../../subscription/harness/pool-store.mjs'
import type { Lines, Seat } from '../../../../subscription/lines.ts'

const row = { ep: { id: 'account', group: 'group' }, scope: 'client', key: 'key', eligible: true,
  limit: 1, groupCap: 1 } as GatewayBinding
const routes: Pick<GatewayRoutes, 'rows' | 'recheck'> = { rows: () => [row], recheck: () => true }
const lines = { totalLimit: () => 1 } as Lines
const request = { attemptId: 'old', scope: row.scope, requestId: 'old', attemptNo: 1,
  accountId: row.ep.id, host: 'gateway', deadline: 120_000 }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-recovery-')), clock = Date.now
  const file = join(dir, 'pool.sqlite')
  let now = 0, admissions = 0, pool: PoolStore
  Date.now = () => now
  function start() {
    pool?.close() // Simulate loss of the owner without finishing its in-flight leases.
    pool = openPoolStore(file, { busyTimeoutMs: 0 })
    const boot = pool.bootOwner(now)
    assert.ok('epoch' in boot)
    const leases = createGatewayLeases(pool, boot.epoch, lines, routes as GatewayRoutes)
    leases.sync()
    const reserve = (requestId: string, deadline = now + 1_800_000) => leases.reserve({
      admit() { admissions++; return true }, finish() {},
    } as unknown as Seat, row, { requestId, deadline } as GatewayTurn)
    return { pool, leases, reserve, epoch: boot.epoch }
  }
  return {
    file, start, at(ms: number) { now = ms }, get admissions() { return admissions },
    close() { Date.now = clock; pool?.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('an interrupted armed lease blocks until its deadline without replay or inferred settlement', async () => {
  const f = fixture()
  try {
    const first = f.start(), step = { ownerScope: 'client', sessionId: 'session', stepKey: 'step' }
    const old = first.pool.acquireLease(request, Date.now())
    assert.ok(old.ok)
    const id = old.lease.leaseId
    assert.ok(first.pool.armLease(id, first.epoch, Date.now(), step).ok)
    f.at(10)
    const next = f.start()
    f.at(request.deadline - 1)
    assert.throws(() => next.reserve('early'), { status: 429 })
    assert.equal(next.pool.getSnapshot().uncertain, 1)
    assert.equal(next.pool.getSnapshot().available, 0)
    f.at(request.deadline)
    next.leases.sync()
    assert.equal(next.pool.getSnapshot().available, 1)
    assert.deepEqual(next.pool.getSnapshot().byHost, [])
    assert.equal(next.pool.getUsageTotals().count, 0)
    assert.equal(next.pool.getPaidStep('client', 'session', 'step')?.markId, id)
    assert.throws(() => next.reserve('old'), /attemptNo/)
    assert.equal(f.admissions, 0)
    const fresh = next.reserve('fresh')
    assert.ok(fresh.admit())
    assert.equal(fresh.admit(), false)
    fresh.finish('ok', { input: 12, output: 3, cacheRead: 2 })
    fresh.finish('ok', { input: 99 })
    assert.ok(await next.leases.drain())
    assert.equal(f.admissions, 1)
    const last = f.start()
    assert.equal(last.pool.getSnapshot().uncertain, 0)
    assert.equal(last.pool.getSnapshot().available, 1)
    assert.deepEqual(last.pool.getUsageTotals(), { count: 1, input: 12, output: 3, cacheRead: 2, cacheWrite: 0, costUnits: 0 })
  } finally { f.close() }
})

test('a long stream renews the crash hold and status retires it only after the last persisted deadline', () => {
  const f = fixture()
  try {
    const first = f.start(), old = first.reserve('old')
    assert.ok(old.admit())
    const initial = first.pool.acquireLease(request, Date.now())
    assert.ok(initial.ok)
    assert.equal(initial.lease.deadline, 120_000)
    for (const ms of [30_000, 90_000, 150_000]) {
      f.at(ms)
      old.alive()
      first.leases.sync()
      assert.equal(first.pool.getSnapshot().active, 1)
    }
    f.at(180_000)
    assert.equal(f.start().pool.getSnapshot().uncertain, 1)
    f.at(269_999)
    const next = f.start()
    assert.throws(() => next.reserve('early'), { status: 429 })
    f.at(270_000)
    const writer = new DatabaseSync(f.file)
    try {
      writer.exec('BEGIN IMMEDIATE')
      assert.equal(next.leases.snapshot().uncertain, 1)
    } finally { writer.close() }
    assert.equal(next.leases.snapshot().uncertain, 0)
    assert.equal(next.pool.getSnapshot().available, 1)
    assert.equal(next.pool.getUsageTotals().count, 0)
    assert.equal(f.admissions, 1)
  } finally { f.close() }
})

test('the turn deadline caps renewal, and other hosts keep their uncertainty contract', () => {
  const f = fixture()
  try {
    const first = f.start(), old = first.reserve('old', 135_000)
    assert.ok(old.admit())
    f.at(60_000)
    old.alive()
    f.at(135_001)
    const next = f.start()
    assert.equal(next.pool.getSnapshot().available, 1)
    const other = next.pool.acquireLease({ ...request, host: 'DSH', requestId: 'dsh', attemptId: 'dsh', deadline: 150_000 }, Date.now())
    assert.ok(other.ok)
    assert.ok(next.pool.armLease(other.lease.leaseId, next.epoch, Date.now()).ok)
    f.at(180_000)
    const last = f.start()
    assert.deepEqual(last.pool.getSnapshot().byHost, [{ host: 'DSH', held: 0, active: 0, uncertain: 1 }])
    assert.throws(() => last.reserve('early'), { status: 429 })
  } finally { f.close() }
})
